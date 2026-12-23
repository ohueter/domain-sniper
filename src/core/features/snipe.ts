import { WHOIS_REFUSED, whoisLookup } from "../whois.js";
import { ORDER_RETRIES_TEXT, ORDER_RETRY_DELAYS_MS, registerDomain, registrarLabel, loadConfigFromEnv, type RegistrarConfig } from "../registrar.js";
import { assertValidDomain } from "../validate.js";
import {
  addSnipe, getActiveSnipe, getActiveSnipes, getAllSnipes, getState, setState, updateSnipeStatus, updateSnipeCheck,
  countOrderAttempt, markSnipeRegistered, resetOrderAttempts, type SnipeStatus, type SnipePhase,
} from "../db.js";
import { isInRegistryDns } from "./registry-dns.js";
import { LOOKUP_FAILURES_BEFORE_NOTIFY, describeRegistered, notify } from "./notify.js";
import { describeSnipes, isActiveSnipe, lastReportTime } from "./snipe-report.js";

export interface SnipeConfig {
  registrarConfig: RegistrarConfig | null;
  webhookUrl?: string;
  maxPrice?: number;
  onStatusChange?: (domain: string, status: SnipeStatus, phase: SnipePhase, message: string) => void;
  onRegistered?: (domain: string) => void;
  onFailed?: (domain: string, error: string) => void;
  onNotifyError?: (message: string) => void;
}

export interface SnipeTarget {
  domain: string;
  maxPrice: number | null;
  expiryDate: string | null;
  status: SnipeStatus;
  phase: SnipePhase;
  checkCount: number;
  lastChecked: string | null;
  lastStatus: string | null;
  updatedAt: string;
}

// Phase intervals
const PHASE_INTERVALS: Record<SnipePhase, number> = {
  hourly: 3600000,      // 1 hour — domain is registered, just watching
  frequent: 300000,     // 5 minutes — domain expired, checking often
  aggressive: 30000,    // 30 seconds — domain in pending delete, sniping
};

const TICK_MS = 30_000;

/**
 * Without an expiry date, nothing announces that a domain drops. The registry's DNS server is then
 * asked every minute, which is cheap, and a full lookup follows when the domain is missing there.
 * Registries hold deleted domains back for weeks, so that lookup is repeated less often.
 */
const DNS_MS = 60_000;
/** Here, that lookup is repeated every minute as well, and DNS is asked even with an expiry date. */
const MINUTE_TLDS = new Set(["de", "md"]);
const MINUTE_MS = 60_000;
/** Back to the normal intervals for this long when the whois server says that we ask too often. */
const PAUSE_AFTER_REFUSAL_MS = 3600_000;

const getTld = (domain: string) => domain.split(".").pop()!.toLowerCase();

/** Beginning of last_status after a failed order */
const ORDER_REFUSED = "reg-failed: ";

const LAST_REPORT = "last_snipe_report";
const REPORT_RETRY_MS = 3600_000;

/** "Taken" this often in a row means that a domain will not drop after all. One such answer can be a mistake. */
const TAKEN_BEFORE_SLOWDOWN = 3;

export class SnipeEngine {
  private config: SnipeConfig;
  private timer: ReturnType<typeof setInterval> | null = null;
  private _running = false;
  private stopping = false;
  private ticking = false;
  private order: Promise<void> | null = null; // the one in progress
  private lookupFailures = new Map<string, number>(); // in a row, by domain
  private takenAnswers = new Map<string, number>(); // in a row, by domain that was about to drop
  private lastDnsCheck = new Map<string, number>(); // by domain
  private refusedUntil = new Map<string, number>(); // by TLD

  private nextReportAttempt = 0;

  constructor(config: SnipeConfig) {
    this.config = config;
  }

  get running() { return this._running; }

  async start(): Promise<void> {
    if (this._running) return;
    this._running = true;
    this.stopping = false;

    this.emit("engine", "watching", "hourly", "Snipe engine started");

    // Main loop — check every 30s, but only act on domains whose interval has elapsed
    this.timer = setInterval(() => { void this.tick(); }, TICK_MS);

    // Run immediately
    await this.tick();
  }

  /** Starts nothing new. Resolves when an order in progress is finished, so that its result is saved. */
  async stop(): Promise<void> {
    this._running = false;
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.order;
  }

  private emit(domain: string, status: SnipeStatus, phase: SnipePhase, message: string) {
    this.config.onStatusChange?.(domain, status, phase, message);
  }

  private async tick(): Promise<void> {
    // With many domains a round takes longer than 30s. A second one could order a domain twice.
    if (!this._running || this.ticking) return;
    this.ticking = true;
    try {
      await this.checkDueDomains();
      await this.reportIfDue();
    } catch (err: unknown) {
      // For example a locked database. The next round tries again.
      this.emit("engine", "watching", "hourly", `⚠ Check failed: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      this.ticking = false;
    }
  }

  /** A sign of life once a week. Without it, nobody would notice that the engine is gone. */
  private async reportIfDue(): Promise<void> {
    const now = Date.now();
    if (!this._running || now < this.nextReportAttempt) return;
    const last = getState(LAST_REPORT);
    if (last && Number(last) >= lastReportTime(now)) return;

    const snipes = getSnipeList();
    // The first one comes on the next regular day
    if (last && snipes.some(isActiveSnipe)) {
      const results = await notify(describeSnipes(snipes, true, now), {
        webhookUrl: this.config.webhookUrl,
        onError: this.config.onNotifyError,
      });
      if (results.length > 0 && results.every((r) => r.error)) {
        this.nextReportAttempt = now + REPORT_RETRY_MS;
        return;
      }
      this.emit("engine", "watching", "hourly", "Weekly report sent");
    }
    setState(LAST_REPORT, String(now));
  }

  private async checkDueDomains(): Promise<void> {
    for (const snipe of getActiveSnipes()) {
      if (!this._running) return;
      if (!(await this.isDue(snipe))) continue;

      await this.checkDomain(snipe);

      // Small delay between domains to avoid rate limiting
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  private async isDue(snipe: any): Promise<boolean> {
    if (!snipe.last_checked) return true;
    // Checks end a little after the round began. Without the tolerance, every second round is skipped.
    const elapsed = Date.now() - new Date(snipe.last_checked + "Z").getTime() + TICK_MS / 2;
    if (snipe.order_attempts > 0 && snipe.last_status?.startsWith(ORDER_REFUSED)) {
      return elapsed >= (ORDER_RETRY_DELAYS_MS[snipe.order_attempts - 1] ?? 0);
    }
    const phase: SnipePhase = snipe.phase in PHASE_INTERVALS ? snipe.phase : "hourly";
    if (elapsed >= PHASE_INTERVALS[phase]) return true;

    const tld = getTld(snipe.domain);
    if ((this.refusedUntil.get(tld) ?? 0) > Date.now()) return false;
    const everyMinute = MINUTE_TLDS.has(tld);
    if (everyMinute && phase !== "hourly") return elapsed >= MINUTE_MS;
    if (phase !== "hourly" || (!everyMinute && snipe.expiry_date)) return false;
    if (elapsed < (everyMinute ? MINUTE_MS : PHASE_INTERVALS.frequent)) return false;

    if (Date.now() - (this.lastDnsCheck.get(snipe.domain) ?? 0) + TICK_MS / 2 < DNS_MS) return false;
    this.lastDnsCheck.set(snipe.domain, Date.now());
    // Without an answer from DNS, the full lookup has to tell
    return !(await isInRegistryDns(snipe.domain).catch(() => false));
  }

  private async checkDomain({ domain }: { domain: string }): Promise<void> {
    try {
      const whois = await whoisLookup(domain);
      // The list may have changed since this round began: do not buy what was removed, or above a new limit
      const snipe = getActiveSnipe(domain);
      if (!snipe) return;

      if (whois.error) {
        // Unknown is not "taken": the domain could be free without us noticing
        if (whois.error.includes(WHOIS_REFUSED)) this.refusedUntil.set(getTld(domain), Date.now() + PAUSE_AFTER_REFUSAL_MS);
        const failures = (this.lookupFailures.get(domain) ?? 0) + 1;
        this.lookupFailures.set(domain, failures);
        updateSnipeCheck(domain, `error: ${whois.error}`);
        this.emit(domain, snipe.status, snipe.phase, `⚠ ${domain} could not be checked: ${whois.error}`);
        if (failures === LOOKUP_FAILURES_BEFORE_NOTIFY) {
          await this.notify(domain, "unknown", `${domain} could not be checked ${failures} times in a row, so it cannot be bought if it becomes available. Still trying. Reason: ${whois.error}`);
        }
        return;
      }
      this.lookupFailures.delete(domain);
      if (whois.available || whois.expired) this.takenAnswers.delete(domain);

      if (whois.available) {
        if (this.stopping) return;
        // DOMAIN IS AVAILABLE — attempt registration!
        this.emit(domain, "registering", "aggressive", `${domain} is AVAILABLE — registering!`);
        updateSnipeStatus(domain, "registering", "aggressive");

        this.order = this.attemptRegistration(domain, snipe);
        try {
          await this.order;
        } finally {
          this.order = null;
        }
        return;
      }

      if (whois.expired) {
        // Domain is expired — ramp up checking
        const currentPhase = snipe.phase as SnipePhase;

        // The last days before the drop. In the weeks before, while the owner can still restore the
        // domain, registries report "redemption period" as well.
        const status = whois.status.join().toLowerCase().replace(/\s/g, "");
        const isPendingDelete = status.includes("pendingdelete") && !status.includes("redemptionperiod");

        if (isPendingDelete) {
          // About to drop — go aggressive
          if (currentPhase !== "aggressive") {
            updateSnipeStatus(domain, "dropping", "aggressive");
            this.emit(domain, "dropping", "aggressive", `${domain} is PENDING DELETE — checking every 30s!`);
            await this.notify(domain, "dropping", `${domain} is in pending delete — sniping aggressively!`);
          }
        } else {
          // Expired but not yet pending delete
          if (currentPhase === "hourly") {
            updateSnipeStatus(domain, "expiring", "frequent");
            this.emit(domain, "expiring", "frequent", `${domain} has EXPIRED — checking every 5 min`);
            await this.notify(domain, "expiring", `${domain} has expired — monitoring closely`);
          }
        }

        updateSnipeCheck(domain, "expired", whois.expiryDate);
      } else {
        // Still registered and active
        updateSnipeCheck(domain, "taken", whois.expiryDate);

        if (snipe.phase !== "hourly") {
          const answers = (this.takenAnswers.get(domain) ?? 0) + 1;
          this.takenAnswers.set(domain, answers);
          if (answers >= TAKEN_BEFORE_SLOWDOWN) {
            this.takenAnswers.delete(domain);
            const ordered = snipe.order_attempts > 0;
            resetOrderAttempts(domain);
            updateSnipeStatus(domain, "watching", "hourly");
            const message = `${domain} is registered again: it was renewed, or somebody else got it. Back to checking every hour.`
              + (ordered ? " Look into your registrar account as well: one of the failed orders may have gone through after all." : "");
            this.emit(domain, "watching", "hourly", message);
            await this.notify(domain, "taken", message);
          }
          return;
        }

        // Check if expiry date is approaching
        if (whois.expiryDate) {
          const daysLeft = Math.floor((new Date(whois.expiryDate).getTime() - Date.now()) / 86400000);
          if (daysLeft <= 30 && snipe.phase === "hourly") {
            this.emit(domain, "watching", "hourly", `${domain} expires in ${daysLeft} days`);
          }
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Check failed";
      updateSnipeCheck(domain, `error: ${msg}`);
    }
  }

  private async attemptRegistration(domain: string, snipe: any): Promise<void> {
    const config = this.config.registrarConfig || loadConfigFromEnv();
    if (!config?.apiKey) {
      updateSnipeCheck(domain, `${ORDER_REFUSED}no registrar configured`);
      updateSnipeStatus(domain, "failed");
      this.emit(domain, "failed", "aggressive", "No registrar configured — cannot register");
      this.config.onFailed?.(domain, "No registrar configured");
      await this.notify(domain, "failed", `${domain} is available but no registrar configured!`);
      return;
    }

    const attempt = countOrderAttempt(domain);
    if (attempt > ORDER_RETRY_DELAYS_MS.length + 1) {
      // Only if the program ended during the last attempt
      await this.giveUp(domain, "the last order was interrupted, so check your registrar account");
      return;
    }

    // registerDomain refuses to buy if the price is above the limit or unknown
    const maxPrice: number | undefined = snipe.max_price ?? this.config.maxPrice;
    const result = await registerDomain(domain, config, { maxPrice }).catch((err: unknown) => (
      { success: false as const, error: err instanceof Error ? err.message : "Registration error", priceBlocked: false }
    ));

    if (result.success) {
      const { status, message } = describeRegistered([result], registrarLabel(config));
      updateSnipeCheck(domain, result.pending ? "ordered, but not confirmed yet" : "bought");
      markSnipeRegistered(domain);
      this.emit(domain, "registered", "aggressive", message);
      this.config.onRegistered?.(domain);
      await this.notify(domain, status, message);
    } else if (result.priceBlocked) {
      // Retrying will not change the price — stop and tell the user
      const error = result.error || "Price limit";
      updateSnipeCheck(domain, `price-blocked: ${error}`);
      updateSnipeStatus(domain, "failed");
      this.emit(domain, "failed", "aggressive", `Not registered: ${error}`);
      this.config.onFailed?.(domain, error);
      await this.notify(domain, "failed", `${domain} is available but was not bought: ${error}`);
    } else if (attempt > ORDER_RETRY_DELAYS_MS.length) {
      await this.giveUp(domain, result.error ?? "unknown");
    } else {
      updateSnipeCheck(domain, `${ORDER_REFUSED}${result.error}`);
      this.emit(domain, "dropping", "aggressive", `Order ${attempt} of ${ORDER_RETRY_DELAYS_MS.length + 1} failed: ${result.error}`);
      if (attempt === 1) {
        await this.notify(domain, "failed", `${domain} is available, but could not be registered. ${ORDER_RETRIES_TEXT} Reason: ${result.error}`);
      }
    }
  }

  private async giveUp(domain: string, reason: string): Promise<void> {
    updateSnipeCheck(domain, `${ORDER_REFUSED}${reason}`);
    updateSnipeStatus(domain, "failed");
    this.emit(domain, "failed", "aggressive", `Given up after ${ORDER_RETRY_DELAYS_MS.length + 1} orders: ${reason}`);
    this.config.onFailed?.(domain, reason);
    await this.notify(domain, "failed", `${domain} is available, but was not bought: given up after ${ORDER_RETRY_DELAYS_MS.length + 1} failed orders. It is no longer watched. To try again, select it in the snipe list and press Enter. Reason: ${reason}`);
  }

  private async notify(domain: string, status: string, message: string): Promise<void> {
    await notify({ domain, status, message }, {
      webhookUrl: this.config.webhookUrl,
      onError: this.config.onNotifyError,
    });
  }
}

// ─── Convenience functions ───────────────────────────────

export function snipeDomain(domain: string, options: {
  expiryDate?: string;
  /** null removes the limit of a domain that is already on the list, undefined keeps it */
  maxPrice?: number | null;
} = {}): number {
  assertValidDomain(domain);
  if (options.maxPrice != null && !(options.maxPrice > 0)) {
    throw new Error("Maximum price must be a positive number");
  }
  return addSnipe(domain, {
    expiryDate: options.expiryDate,
    maxPrice: options.maxPrice,
  });
}

export function cancelSnipe(domain: string): void {
  updateSnipeStatus(domain, "cancelled");
}

const toTarget = (s: any): SnipeTarget => ({
  domain: s.domain,
  maxPrice: s.max_price,
  expiryDate: s.expiry_date,
  status: s.status,
  phase: s.phase,
  checkCount: s.check_count,
  lastChecked: s.last_checked,
  lastStatus: s.last_status,
  updatedAt: s.updated_at,
});

export function getSnipeTargets(): SnipeTarget[] {
  return getActiveSnipes().map(toTarget);
}

const LIST_ORDER = ["registering", "dropping", "expiring", "failed", "watching", "registered"];

/** Also those that were bought or failed. The most urgent ones come first. */
export function getSnipeList(): SnipeTarget[] {
  return getAllSnipes().filter((s) => s.status !== "cancelled").map(toTarget).sort((a, b) =>
    LIST_ORDER.indexOf(a.status) - LIST_ORDER.indexOf(b.status)
    || (a.expiryDate ?? "9999").localeCompare(b.expiryDate ?? "9999")
    || a.domain.localeCompare(b.domain));
}

export function createSnipeEngine(config: Partial<SnipeConfig> = {}): SnipeEngine {
  return new SnipeEngine({
    registrarConfig: config.registrarConfig || loadConfigFromEnv(),
    webhookUrl: config.webhookUrl,
    maxPrice: config.maxPrice,
    onStatusChange: config.onStatusChange,
    onRegistered: config.onRegistered,
    onFailed: config.onFailed,
    onNotifyError: config.onNotifyError,
  });
}
