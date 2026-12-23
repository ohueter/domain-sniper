import { whoisLookup } from "../whois.js";
import { ORDER_RETRIES_TEXT, ORDER_RETRY_DELAYS_MS, registerDomain, registrarLabel, type RegistrarConfig } from "../registrar.js";
import { assertValidDomain } from "../validate.js";
import { LOOKUP_FAILURES_BEFORE_NOTIFY, describeRegistered, notify } from "./notify.js";
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export interface DropCatchConfig {
  domain: string;
  registrarConfig: RegistrarConfig;
  maxPrice?: number;              // in the currency of the registrar account (default: no limit)
  pollIntervalMs?: number;       // how often to check (default: 30000 = 30s)
  maxAttempts?: number;           // max polling cycles (default: 2880 = 24h at 30s)
  onStatus?: (status: DropCatchStatus) => void;
  onSuccess?: (domain: string) => void;
  onFailed?: (domain: string, error: string) => void;
  onNotifyError?: (message: string) => void;
}

export interface DropCatchStatus {
  domain: string;
  attempt: number;
  maxAttempts: number;
  phase: "watching" | "detected" | "registering" | "success" | "failed" | "expired_timeout";
  message: string;
  timestamp: string;
}

type ResolvedDropCatchConfig = DropCatchConfig & Required<Pick<DropCatchConfig, "pollIntervalMs" | "maxAttempts">>;

export class DropCatcher {
  private config: ResolvedDropCatchConfig;
  private timer: ReturnType<typeof setInterval> | null = null;
  private attempt = 0;
  private _running = false;
  private _succeeded = false;
  private lookupFailures = 0; // in a row
  private polling = false;
  private failedOrders = 0;
  private nextOrder = 0;

  constructor(config: DropCatchConfig) {
    assertValidDomain(config.domain);
    this.config = {
      pollIntervalMs: 30000,
      maxAttempts: 2880,
      ...config,
    };
  }

  get running() { return this._running; }
  get succeeded() { return this._succeeded; }

  private emit(phase: DropCatchStatus["phase"], message: string) {
    this.config.onStatus?.({
      domain: this.config.domain,
      attempt: this.attempt,
      maxAttempts: this.config.maxAttempts,
      phase,
      message,
      timestamp: new Date().toISOString(),
    });
  }

  /** Callers may exit the program in onSuccess and onFailed, so wait for this before calling them. */
  private async notify(status: string, message: string): Promise<void> {
    await notify({ domain: this.config.domain, status, message }, { onError: this.config.onNotifyError });
  }

  async start(): Promise<void> {
    if (this._running) return;
    this._running = true;
    this.attempt = 0;

    this.emit("watching", `Monitoring ${this.config.domain} for drop...`);

    // Initial check
    await this.poll();

    // Set up polling
    this.timer = setInterval(() => {
      void this.poll();
    }, this.config.pollIntervalMs);
  }

  stop(): void {
    this._running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async poll(): Promise<void> {
    // One at a time, or a slow order could be sent twice
    if (!this._running || this.polling) return;
    this.polling = true;
    try { await this.check(); } finally { this.polling = false; }
  }

  private async check(): Promise<void> {
    this.attempt++;

    if (this.attempt > this.config.maxAttempts) {
      this.emit("expired_timeout", "Max attempts reached, stopping.");
      this.stop();
      await this.notify("failed", `${this.config.domain} was not caught: it did not become available in time`);
      this.config.onFailed?.(this.config.domain, "Max attempts reached");
      return;
    }

    if (Date.now() < this.nextOrder) return;

    try {
      // Quick DNS check first (faster than full WHOIS)
      const dnsAvailable = await this.quickDnsCheck();

      if (dnsAvailable) {
        this.emit("detected", "Domain may be available! Verifying...");

        // Verify with WHOIS
        const whois = await whoisLookup(this.config.domain);

        if (whois.error) {
          this.lookupFailures++;
          this.emit("failed", `Could not check ${this.config.domain}: ${whois.error} (will retry)`);
          if (this.lookupFailures === LOOKUP_FAILURES_BEFORE_NOTIFY) {
            await this.notify("unknown", `${this.config.domain} may be available, but could not be checked ${this.lookupFailures} times in a row. Still trying. Reason: ${whois.error}`);
          }
          return;
        }
        this.lookupFailures = 0;

        if (whois.available) {
          this.emit("registering", "Domain is available! Attempting registration...");

          // Attempt registration immediately
          const result = await registerDomain(this.config.domain, this.config.registrarConfig, { maxPrice: this.config.maxPrice });

          if (result.success) {
            this._succeeded = true;
            const { status, message } = describeRegistered([result], registrarLabel(this.config.registrarConfig));
            this.emit("success", message);
            this.stop();
            await this.notify(status, message);
            this.config.onSuccess?.(this.config.domain);
          } else if (result.priceBlocked) {
            this.emit("failed", `Not registered: ${result.error}`);
            this.stop();
            await this.notify("failed", `${this.config.domain} is available but was not bought: ${result.error}`);
            this.config.onFailed?.(this.config.domain, result.error || "Price limit");
          } else {
            this.emit("failed", `Registration failed: ${result.error || "Unknown error"}`);
            const delay = ORDER_RETRY_DELAYS_MS[this.failedOrders++];
            if (delay === undefined) {
              this.stop();
              await this.notify("failed", `${this.config.domain} is available, but was not bought: given up after ${this.failedOrders} failed orders. Reason: ${result.error}`);
              this.config.onFailed?.(this.config.domain, result.error || "Order failed");
              return;
            }
            // Polls start a little earlier or later than planned
            this.nextOrder = Date.now() + delay - Math.min(1000, this.config.pollIntervalMs);
            if (this.failedOrders === 1) {
              await this.notify("failed", `${this.config.domain} is available, but could not be registered. ${ORDER_RETRIES_TEXT} Reason: ${result.error}`);
            }
          }
        } else {
          this.emit("watching", `Attempt ${this.attempt}/${this.config.maxAttempts} — DNS empty but WHOIS still registered`);
        }
      } else {
        if (this.attempt % 10 === 0) {
          this.emit("watching", `Attempt ${this.attempt}/${this.config.maxAttempts} — still registered`);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      this.emit("watching", `Check error: ${msg} (will retry)`);
    }
  }

  private async quickDnsCheck(): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync("dig", ["+short", this.config.domain, "NS"], { timeout: 5000 });
      // Empty response = no nameservers = possibly available
      return !stdout.trim();
    } catch {
      return false;
    }
  }
}

export function createDropCatcher(config: DropCatchConfig): DropCatcher {
  return new DropCatcher(config);
}

export function formatDropCatchStatus(status: DropCatchStatus): string {
  const progress = `[${status.attempt}/${status.maxAttempts}]`;
  switch (status.phase) {
    case "watching": return `${progress} Watching ${status.domain}...`;
    case "detected": return `${progress} DETECTED — ${status.domain} may be dropping!`;
    case "registering": return `${progress} REGISTERING ${status.domain}...`;
    case "success": return `${progress} SUCCESS — ${status.message}`;
    case "failed": return `${progress} FAILED — ${status.message}`;
    case "expired_timeout": return `${progress} TIMEOUT — stopped monitoring`;
  }
}
