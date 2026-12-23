import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { version } from "../package.json";
import { whoisLookup, verifyAvailability, parseDomainList, type WhoisResult } from "./core/whois.js";
import {
  checkAvailabilityViaRegistrar, registerDomain, loadConfigFromEnv, registrarLabel, formatPrice,
  type RegistrarConfig, type RegistrationResult,
} from "./core/registrar.js";
import { readFileSync, existsSync } from "fs";
import { theme, borders, statusStyle, type DomainStatus } from "./core/theme.js";
import type { DomainEntry } from "./core/types.js";
import { createEmptyEntry } from "./core/types.js";
import { sanitizeDomainList, safePath, detectTldTypo, parseMaxPrice } from "./core/validate.js";
import { lookupDns } from "./core/features/dns-details.js";
import { httpProbe } from "./core/features/http-probe.js";
import { checkWayback } from "./core/features/wayback.js";
import { calculateDomainAge, daysUntilExpiry } from "./core/features/domain-age.js";
import { expandTlds, type TldPreset } from "./core/features/tld-expand.js";
import { generateVariations } from "./core/features/variations.js";
import { scoreDomain, scoreGrade } from "./core/features/scoring.js";
import { exportToCSV, exportToJSON } from "./core/features/export.js";
import { DomainWatcher, formatInterval } from "./core/features/watch.js";
import { filterDomains, nextStatus, DEFAULT_FILTER, type FilterConfig, type FilterStatus, type SortField } from "./core/features/filter.js";
import { rdapLookup } from "./core/features/rdap.js";
import { checkSsl } from "./core/features/ssl-check.js";
import { discoverSubdomains, getActiveSubdomains } from "./core/features/subdomain-discovery.js";
import { checkMarketplaces } from "./core/features/marketplace.js";
import { describeFound, describeRegistered, notify, type Notification, type FoundDomain } from "./core/features/notify.js";
import { generateSuggestions, generateScoredSuggestions } from "./core/features/domain-suggest.js";
import { addToPortfolio } from "./core/features/portfolio.js";
import { cancelSnipe, snipeDomain, getSnipeList, getSnipeTargets, type SnipeTarget } from "./core/features/snipe.js";
import { SnipeList } from "./snipe-list.js";
import { useScanList } from "./scan-list.js";
import { formatAgo, isActiveSnipe } from "./core/features/snipe-report.js";
import { checkSocialMedia, getAvailablePlatforms } from "./core/features/social-check.js";
import { detectTechStack } from "./core/features/tech-stack.js";
import { checkBlacklists } from "./core/features/blacklist-check.js";
import { estimateBacklinks } from "./core/features/backlinks.js";
import { saveWhoisSnapshot, getLatestDiff, getHistoryCount } from "./core/features/whois-history.js";
import { createDropCatcher, formatDropCatchStatus, type DropCatchStatus } from "./core/features/drop-catch.js";
import { scanPorts } from "./core/features/port-scanner.js";
import { reverseIpLookup } from "./core/features/reverse-ip.js";
import { lookupAsn } from "./core/features/asn-lookup.js";
import { checkEmailSecurity } from "./core/features/email-security.js";
import { checkZoneTransfer } from "./core/features/zone-transfer.js";
import { queryCertTransparency } from "./core/features/cert-transparency.js";
import { detectTakeover } from "./core/features/takeover-detect.js";
import { auditSecurityHeaders } from "./core/features/security-headers.js";
import { detectWaf } from "./core/features/waf-detect.js";
import { scanPaths } from "./core/features/path-scanner.js";
import { checkCors } from "./core/features/cors-check.js";
import { groupDomains, shouldShowGroups, type DomainGroup } from "./core/features/grouping.js";
import { getTimeline, loadHistoryScan, type HistoryTimeline } from "./core/features/history.js";
import { upsertDomain, saveScan, getCached, setCache, clearCache, getScanHistory, getLatestScan, getDomainByName, createSession as dbCreateSession, updateSessionCount, getDbStats, getAllDomains, getPortfolioExpiring } from "./core/db.js";
import { getPortfolioDashboard, getUnacknowledgedAlerts, acknowledgeAllAlerts, getMonthlyReport, addTransaction, updatePortfolioStatus, getCategories, type PortfolioStatus, type TransactionType } from "./core/db.js";
import { generateRenewalCalendar, estimateAnnualRenewalCost } from "./core/features/portfolio-monitor.js";

// ─── Types ────────────────────────────────────────────────

type Mode = "idle" | "input" | "scanning" | "done" | "watching";
type InputMode = "domain" | "file" | "expand" | "variations" | "export" | "suggest" | "snipe" | "snipe-add";

/** The domain whose price limit is being asked for. */
interface SnipePrompt {
  domain: string;
  currency?: string;
  expiryDate?: string;
  /** Expired, so it may drop soon */
  expired?: boolean;
  /** Typed in and never looked up */
  unknown?: boolean;
}

/**
 * Why domains are scanned. The list keeps everything until it is removed.
 * - entered: by the user, who wants to see them now, also those already in the list
 * - generated: variations or suggestions; those already in the list are skipped
 * - refresh: only new results for the list; never buys, even with --auto-register
 */
type ScanReason = "entered" | "generated" | "refresh";

/** A question that y answers with yes and any other key with no. */
interface Confirmation {
  title: string;
  lines: string[];
  /** What y does, in one word */
  yes: string;
  cancelled: string;
}

interface AppProps {
  initialDomains?: string[];
  batchFile?: string;
  autoRegister?: boolean;
}

function pad(s: string, len: number): string {
  return s.length >= len ? s.slice(0, len) : s + " ".repeat(len - s.length);
}

function ts(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

// ─── Main App ─────────────────────────────────────────────

type IntelTab = "overview" | "dns" | "security" | "recon";

export function App({ initialDomains, batchFile, autoRegister = false }: AppProps) {
  const [inputMode, setInputMode] = useState<InputMode>("domain");
  const [inputValue, setInputValue] = useState("");
  // By name, because the order changes when results arrive
  const [selectedDomain, setSelectedDomain] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [showPortfolio, setShowPortfolio] = useState(false);
  // Snipes are what goes on while the dashboard is closed, so show them first
  const [showSnipes, setShowSnipes] = useState(() => {
    if (initialDomains?.length || batchFile) return false;
    try { return getSnipeTargets().length > 0; } catch { return false; }
  });
  const [selectedSnipeDomain, setSelectedSnipeDomain] = useState<string | null>(null);
  const [, refresh] = useState(0);
  const [filter, setFilter] = useState<FilterConfig>({ ...DEFAULT_FILTER });
  const [logs, setLogs] = useState<{ id: number; time: string; msg: string; fg: string }[]>([
    { id: 0, time: ts(), msg: `domsniper v${version} — recon off (n toggles)`, fg: theme.textMuted },
    { id: 1, time: ts(), msg: "Press ? for all commands", fg: theme.textMuted },
  ]);
  const [registrarConfig] = useState<RegistrarConfig | null>(loadConfigFromEnv());
  const [reconMode, setReconMode] = useState(false);
  const [showActionMenu, setShowActionMenu] = useState(false);
  const [watcher, setWatcher] = useState<DomainWatcher | null>(null);
  const [watchCycle, setWatchCycle] = useState(0);
  const [intelTab, setIntelTab] = useState<IntelTab>("overview");
  const [scanProgress, setScanProgress] = useState<{ current: number; total: number } | null>(null);
  const [showGroups, setShowGroups] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [historyIndex, setHistoryIndex] = useState(0);

  const { width, height } = useTerminalDimensions();
  const renderer = useRenderer();
  const processingRef = useRef(false);
  const logIdRef = useRef(2);
  // Available and expired domains of the current scan, for the notification at its end
  const foundInScan = useRef<FoundDomain[]>([]);
  // What happens when the user presses y, and the overlay describing it
  const pendingConfirmation = useRef<(() => void) | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const snipePrompt = useRef<SnipePrompt | null>(null);
  const modeBeforePrompt = useRef<Mode>("done");

  // The engine is another program and changes the list while it is on screen
  useEffect(() => {
    if (!showSnipes) return;
    const timer = setInterval(() => refresh((n) => n + 1), 5000);
    return () => clearInterval(timer);
  }, [showSnipes]);

  // ─── Log ────────────────────────────────────────────────

  const log = useCallback((msg: string, fg: string = theme.textSecondary) => {
    const id = logIdRef.current++;
    setLogs((prev) => [...prev.slice(-80), { id, time: ts(), msg, fg }]);
  }, []);

  const [domains, setDomains] = useScanList((message) => log(message, theme.error));
  const [mode, setMode] = useState<Mode>(initialDomains?.length || batchFile ? "scanning" : domains.length > 0 ? "done" : "idle");

  /** Does nothing if the domain has been removed from the list. */
  const updateDomain = useCallback((domain: string, change: (entry: DomainEntry) => DomainEntry) => {
    setDomains((prev) => prev.map((d) => (d.domain === domain ? change(d) : d)));
  }, []);

  /** No desktop notification: whoever scans or buys here is looking at the result. */
  const notifyFromHere = useCallback((notification: Notification) => {
    void notify(notification, { desktop: false, onError: (message) => log(message, theme.error) });
  }, [log]);

  // ─── Domain Processing ──────────────────────────────────

  const processDomain = useCallback(async (domain: string): Promise<DomainEntry> => {
    // Check cache first (5-minute TTL for regular, skip for recon)
    if (!reconMode) {
      const cached = getCached(domain, "scan");
      if (cached) {
        try {
          const entry = JSON.parse(cached) as DomainEntry;
          log(`↻ CACHED ${domain}`, theme.textDisabled);
          return entry;
        } catch {}
      }
    }

    const entry: DomainEntry = {
      ...createEmptyEntry(domain),
      status: "checking",
      scannedAt: new Date().toISOString(),
    };
    try {
      const rdap = await rdapLookup(domain);
      const whois = await whoisLookup(domain, rdap);
      entry.whois = whois;
      if (whois.error) { entry.status = "error"; entry.error = whois.error; log(`ERR ${domain}: ${whois.error}`, theme.error); return entry; }

      const verification = await verifyAvailability(domain, whois);
      entry.verification = verification;

      if (registrarConfig?.apiKey) {
        try {
          const regCheck = await checkAvailabilityViaRegistrar(domain, registrarConfig);
          entry.registrarCheck = { available: regCheck.available, price: regCheck.price, currency: regCheck.currency };
        } catch (err: unknown) {
          log(`REG check failed: ${err instanceof Error ? err.message : "unknown"}`, theme.warning);
        }
      }

      if (whois.available && verification.confidence === "high") { entry.status = "available"; log(`● AVAIL ${domain} [${verification.confidence}]`, theme.primary); }
      else if (whois.expired) { entry.status = "expired"; log(`◈ EXPRD ${domain}`, theme.pending); }
      else if (whois.available) { entry.status = "available"; log(`● AVAIL ${domain} [${verification.confidence}]`, theme.primary); }
      else { entry.status = "taken"; log(`✕ TAKEN ${domain}`, theme.textDisabled); }

      // New features — run in parallel, don't block on failures
      const [dns, probe, wayback, ssl, subdomains, marketplace, social, techStack, blacklist, backlinks] = await Promise.all([
        lookupDns(domain).catch(() => null),
        httpProbe(domain).catch(() => null),
        checkWayback(domain).catch(() => null),
        checkSsl(domain).catch(() => null),
        discoverSubdomains(domain).catch(() => null),
        checkMarketplaces(domain).catch(() => null),
        checkSocialMedia(domain).catch(() => null),
        detectTechStack(domain).catch(() => null),
        checkBlacklists(domain).catch(() => null),
        estimateBacklinks(domain).catch(() => null),
      ]);
      entry.dns = dns;
      entry.httpProbe = probe;
      entry.wayback = wayback;
      entry.rdap = rdap;
      entry.ssl = ssl;
      entry.subdomains = subdomains;
      entry.marketplace = marketplace;
      entry.socialMedia = social;
      entry.techStack = techStack;
      entry.blacklist = blacklist;
      entry.backlinks = backlinks;
      entry.domainAge = calculateDomainAge(entry.whois?.createdDate ?? null);

      // Recon features — only run in recon mode
      if (reconMode) {
        const [ports, reverseIp, asn, emailSec, zoneXfer, certs, takeover, secHeaders, waf, paths, cors] = await Promise.all([
          scanPorts(domain).catch(() => null),
          reverseIpLookup(domain).catch(() => null),
          lookupAsn(domain).catch(() => null),
          checkEmailSecurity(domain).catch(() => null),
          checkZoneTransfer(domain).catch(() => null),
          queryCertTransparency(domain).catch(() => null),
          detectTakeover(domain).catch(() => null),
          auditSecurityHeaders(domain).catch(() => null),
          detectWaf(domain).catch(() => null),
          scanPaths(domain).catch(() => null),
          checkCors(domain).catch(() => null),
        ]);
        entry.portScan = ports;
        entry.reverseIp = reverseIp;
        entry.asn = asn;
        entry.emailSecurity = emailSec;
        entry.zoneTransfer = zoneXfer;
        entry.certTransparency = certs;
        entry.takeover = takeover;
        entry.securityHeaders = secHeaders;
        entry.waf = waf;
        entry.pathScan = paths;
        entry.cors = cors;
      }

      // Save WHOIS snapshot for history tracking
      if (entry.whois && !entry.whois.error) {
        try { saveWhoisSnapshot(entry.whois); } catch {}
      }

      if (entry.status === "available" || entry.status === "expired") {
        foundInScan.current.push({ domain: entry.domain, status: entry.status });
      }

      // Save to cache (5 min TTL) and database
      setCache(domain, "scan", JSON.stringify(entry), 5);
      try {
        const domainId = upsertDomain(domain);
        const score = scoreDomain(domain);
        saveScan(domainId, entry.status, entry, undefined, score.total);
      } catch {}

      return entry;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Unknown error";
      entry.status = "error"; entry.error = message;
      log(`ERR ${domain}: ${message}`, theme.error);
      return entry;
    }
  }, [registrarConfig, reconMode, log]);

  const processAllDomains = useCallback(async (domainList: string[], reason: ScanReason) => {
    if (processingRef.current) return;

    // Deduplicate
    const uniqueList = [...new Set(domainList)];

    const existingDomains = new Set(domains.map((d) => d.domain));
    const newDomains = reason === "generated" ? uniqueList.filter((d) => !existingDomains.has(d)) : uniqueList;

    if (newDomains.length === 0) {
      log("All domains already in list", theme.textMuted);
      return;
    }
    if (reason === "entered") setSelectedDomain(newDomains[0]!);

    if (newDomains.length < domainList.length) {
      log(`Skipped ${domainList.length - newDomains.length} duplicate(s)`, theme.textDisabled);
    }

    processingRef.current = true;
    foundInScan.current = [];
    setMode("scanning");

    let sessionId: number | undefined;
    try { sessionId = dbCreateSession(); } catch {}

    setDomains((prev) => [...prev, ...newDomains.filter((d) => !existingDomains.has(d)).map(createEmptyEntry)]);

    log(`━━━ Scanning ${newDomains.length} domain${newDomains.length > 1 ? "s" : ""} ━━━`, theme.info);
    setScanProgress({ current: 0, total: newDomains.length });

    // Concurrent pool
    const CONCURRENCY = 5;
    let nextIdx = 0;

    async function worker() {
      while (nextIdx < newDomains.length) {
        const domain = newDomains[nextIdx++]!;
        updateDomain(domain, (d) => ({ ...d, status: "checking" }));

        const result = await processDomain(domain);
        updateDomain(domain, (d) => ({ ...result, tagged: d.tagged }));
        setScanProgress((prev) => prev ? { ...prev, current: prev.current + 1 } : null);

        if (autoRegister && reason !== "refresh" && registrarConfig?.apiKey && (result.status === "available" || result.status === "expired")) {
          updateDomain(domain, (d) => ({ ...d, status: "registering" }));
          try {
            const regResult = await registerDomain(domain, registrarConfig);
            updateDomain(domain, (d) => ({ ...d, status: regResult.success ? "registered" : result.status, registration: regResult }));
            log(regResult.success ? `★ ${regResult.message}` : `FAIL ${domain}: ${regResult.error}`, regResult.success ? theme.secondary : theme.error);
            if (regResult.success) {
              // It is ours now, so the message about the scan must not call it available
              foundInScan.current = foundInScan.current.filter((d) => d.domain !== domain);
              notifyFromHere(describeRegistered([regResult], registrarLabel(registrarConfig)));
            }
          } catch (err: unknown) {
            log(`REG failed: ${err instanceof Error ? err.message : "unknown"}`, theme.error);
          }
        }

        // Rate limit per worker
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    const workers = Array.from(
      { length: Math.min(CONCURRENCY, newDomains.length) },
      () => worker()
    );
    await Promise.all(workers);

    try { if (sessionId) updateSessionCount(sessionId, newDomains.length); } catch {}

    processingRef.current = false;
    setScanProgress(null);
    setMode("done");
    log("━━━ Scan complete ━━━", theme.info);

    if (foundInScan.current.length > 0) notifyFromHere(describeFound(foundInScan.current));
  }, [autoRegister, registrarConfig, processDomain, updateDomain, log, notifyFromHere, domains]);

  // ─── Init ───────────────────────────────────────────────

  useEffect(() => {
    if (batchFile && existsSync(batchFile)) {
      const content = readFileSync(batchFile, "utf-8");
      const list = parseDomainList(content);
      if (list.length > 0) processAllDomains(list, "entered");
    } else if (initialDomains?.length) {
      processAllDomains(initialDomains, "entered");
    }
  }, []);

  // ─── Filtered domains ──────────────────────────────────

  const filteredDomains = useMemo(() => filterDomains(domains, filter), [domains, filter]);
  const domainGroups = useMemo(() => {
    if (!showGroups || filteredDomains.length < 4) return null;
    return groupDomains(filteredDomains);
  }, [filteredDomains, showGroups]);
  const selectedIndex = Math.max(0, filteredDomains.findIndex((d) => d.domain === selectedDomain));
  const selected = filteredDomains[selectedIndex] || null;
  const setSelectedIndex = (next: number | ((index: number) => number)) => {
    setSelectedDomain((current) => {
      const index = Math.max(0, filteredDomains.findIndex((d) => d.domain === current));
      return filteredDomains[typeof next === "number" ? next : next(index)]?.domain ?? null;
    });
  };

  const listRef = useRef<ScrollBoxRenderable>(null);
  useEffect(() => {
    if (!selected) return;
    // A row that was just added has no position before the next frame
    const timer = setTimeout(() => listRef.current?.scrollChildIntoView(`row-${selected.domain}`), 50);
    return () => clearTimeout(timer);
  }, [selected?.domain, selectedIndex, showSnipes, showPortfolio]);

  // ─── Snipe list ─────────────────────────────────────────

  const snipes = (() => {
    if (!showSnipes) return [];
    try { return getSnipeList(); } catch { return []; }
  })();
  // By name, because the order changes while the list is on screen
  const selectedSnipe = snipes.find((s) => s.domain === selectedSnipeDomain) ?? snipes[0] ?? null;

  // ─── Keyboard ───────────────────────────────────────────

  useKeyboard((e) => {
    const key = e.name;
    const ctrl = e.ctrl;

    if (ctrl && key === "c") { watcher?.stop(); renderer.destroy(); process.exit(0); }
    if (key === "q" && mode !== "input") { watcher?.stop(); renderer.destroy(); process.exit(0); }

    // ── Confirmation: y means yes, any other key cancels ──
    const confirmed = pendingConfirmation.current;
    if (confirmed) {
      pendingConfirmation.current = null;
      setConfirmation(null);
      if (key === "y") confirmed();
      else log(confirmation?.cancelled ?? "Cancelled", theme.textMuted);
      return;
    }

    // Toggle help
    if (key === "?" && mode !== "input") { setShowHelp((v) => !v); return; }
    if (showHelp && key === "escape") { setShowHelp(false); return; }
    if (showHelp) return; // Consume all keys while help is shown

    // ── Snipe list ──
    if (key === "t" && mode !== "input" && !showActionMenu) {
      setShowSnipes((v) => !v);
      setShowPortfolio(false);
      setShowHistory(false);
      return;
    }
    if (showSnipes && mode !== "input") {
      const move = (by: number) => {
        const index = selectedSnipe ? snipes.indexOf(selectedSnipe) : 0;
        setSelectedSnipeDomain(snipes[Math.max(0, Math.min(snipes.length - 1, index + by))]?.domain ?? null);
      };
      if (key === "up" || key === "k") move(-1);
      else if (key === "down" || key === "j") move(1);
      else if (key === "pageup") move(-10);
      else if (key === "pagedown") move(10);
      else if (key === "a") {
        if (processingRef.current) log("Wait for the scan to finish, then press a again", theme.textMuted);
        else openPrompt("snipe-add");
      }
      else if (key === "return" && selectedSnipe) changeSnipe(selectedSnipe);
      else if ((key === "x" || key === "backspace" || key === "delete") && selectedSnipe) confirmRemoveSnipe(selectedSnipe);
      else if (key === "escape") setShowSnipes(false);
      // These belong to the rest of the dashboard, so go back to it
      const leaves = key === "b" || ((key === "/" || key === "i") && mode !== "scanning");
      if (!leaves) return;
      setShowSnipes(false);
    }

    // ── History panel ──
    if (showHistory && selected) {
      if (key === "escape") { setShowHistory(false); return; }
      if (key === "up" || key === "k") { setHistoryIndex((i) => Math.max(0, i - 1)); return; }
      if (key === "down" || key === "j") { setHistoryIndex((i) => i + 1); return; }

      // Load selected historical scan
      if (key === "return") {
        const timeline = getTimeline(selected.domain, 20);
        const entry = timeline.entries[historyIndex];
        if (entry) {
          const scan = loadHistoryScan(entry.id);
          if (scan) {
            updateDomain(selected.domain, (d) => ({ ...scan, scannedAt: `${entry.scannedAt.replace(" ", "T")}Z`, tagged: d.tagged }));
            log(`Loaded scan from ${entry.scannedAt}`, theme.info);
          }
        }
        setShowHistory(false);
        return;
      }

      return; // Consume all keys while history is open
    }

    // ── Action menu mode ──
    if (showActionMenu && selected) {
      if (key === "escape") { setShowActionMenu(false); return; }

      // Rescan
      if (key === "return") {
        setShowActionMenu(false);
        clearCache(selected.domain);
        updateDomain(selected.domain, (d) => ({ ...createEmptyEntry(d.domain), tagged: d.tagged, status: "checking" }));
        void processDomain(selected.domain).then((result) => updateDomain(selected.domain, (d) => ({ ...result, tagged: d.tagged })));
        log(`Rescanning ${selected.domain}...`, theme.info);
        return;
      }

      // Remove from the list
      if (key === "backspace" || key === "delete") {
        setShowActionMenu(false);
        removeFromList([selected]);
        return;
      }

      // Register
      if (key === "r" && (selected.status === "available" || selected.status === "expired") && registrarConfig?.apiKey) {
        setShowActionMenu(false);
        confirmRegister([selected]);
        return;
      }

      // Snipe
      if (key === "z") {
        setShowActionMenu(false);
        askForSnipe(selected);
        return;
      }

      // Add to portfolio
      if (key === "p") {
        setShowActionMenu(false);
        try {
          addToPortfolio(selected.domain, {
            registrar: selected.whois?.registrar || selected.rdap?.registrar || "unknown",
            expiryDate: selected.whois?.expiryDate || selected.rdap?.expiryDate || "",
          });
          log(`Added ${selected.domain} to portfolio`, theme.info);
        } catch (err: unknown) {
          log(`Portfolio: ${err instanceof Error ? err.message : "failed"}`, theme.error);
        }
        return;
      }

      // Suggest alternatives
      if (key === "d") {
        setShowActionMenu(false);
        const name = selected.domain.split(".")[0] || "";
        const existingDomains = new Set(domains.map((d) => d.domain));
        const suggestions = generateScoredSuggestions(name, ["com", "io", "dev", "app", "co"], 20);
        const newSuggestions = suggestions.filter((s) => !existingDomains.has(s.domain));
        if (newSuggestions.length > 0) {
          log(`Generated ${newSuggestions.length} suggestions from "${name}" (top: ${newSuggestions[0]!.domain} ${newSuggestions[0]!.grade})`, theme.info);
          processAllDomains(newSuggestions.map((s) => s.domain), "generated");
          setShowGroups(true);
        } else {
          log(`All suggestions for "${name}" already in list`, theme.textMuted);
        }
        return;
      }

      // Variations
      if (key === "v") {
        setShowActionMenu(false);
        const vars = generateVariations(selected.domain);
        log(`Generated ${vars.length} variations of ${selected.domain}`, theme.info);
        if (vars.length > 0) { processAllDomains(vars, "generated"); setShowGroups(true); }
        return;
      }

      // TLD expansion
      if (key === "e") {
        setShowActionMenu(false);
        const name = selected.domain.split(".")[0] || "";
        const expanded = expandTlds(name, "popular");
        log(`Expanded "${name}" into ${expanded.length} TLD variants`, theme.info);
        if (expanded.length > 0) { processAllDomains(expanded, "generated"); setShowGroups(true); }
        return;
      }

      // Export
      if (key === "x") {
        setShowActionMenu(false);
        setInputMode("export");
        setMode("input");
        setInputValue("");
        return;
      }

      // Watch
      if (key === "w") {
        setShowActionMenu(false);
        updateDomain(selected.domain, (d) => ({ ...d, tagged: true }));
        log(`Tagged ${selected.domain} for watching`, theme.info);
        return;
      }

      // Clear cache
      if (key === "c") {
        setShowActionMenu(false);
        const count = clearCache(selected.domain);
        log(`Cleared cache for ${selected.domain} (${count} entries)`, theme.info);
        return;
      }

      // History panel
      if (key === "h") {
        setShowActionMenu(false);
        setShowHistory(true);
        setHistoryIndex(0);
        return;
      }

      // Load previous
      if (key === "l") {
        setShowActionMenu(false);
        try {
          const prevScan = getLatestScan(selected.domain);
          if (prevScan) {
            updateDomain(selected.domain, (d) => ({ ...prevScan, tagged: d.tagged }));
            log(`Loaded last saved scan for ${selected.domain}`, theme.info);
          } else {
            log(`No saved scan for ${selected.domain}`, theme.textMuted);
          }
        } catch { log("Could not load scan", theme.error); }
        return;
      }

      return; // Consume all other keys while menu is open
    }

    // Toggle portfolio dashboard
    if (key === "b" && mode !== "input") { setShowPortfolio((v) => !v); return; }
    if (showPortfolio && key === "escape") { setShowPortfolio(false); return; }

    // ── Tab switching for INTEL panel (Issue 1) ──
    if (key === "tab" && mode !== "input") {
      const tabs: IntelTab[] = ["overview", "dns", "security", "recon"];
      setIntelTab((current) => {
        const idx = tabs.indexOf(current);
        return tabs[(idx + 1) % tabs.length]!;
      });
      return;
    }
    if ((key === "backtick" || (e.shift && key === "tab")) && mode !== "input") {
      const tabs: IntelTab[] = ["overview", "dns", "security", "recon"];
      setIntelTab((current) => {
        const idx = tabs.indexOf(current);
        return tabs[(idx - 1 + tabs.length) % tabs.length]!;
      });
      return;
    }

    // ── Input triggers ──
    if (mode !== "input" && mode !== "scanning") {
      if (key === "/" || key === "i") { setInputMode("domain"); setMode("input"); setInputValue(""); return; }
      if (key === "f") { setInputMode("file"); setMode("input"); setInputValue(""); log("Enter file path...", theme.textMuted); return; }
      if (key === "e") { setInputMode("expand"); setMode("input"); setInputValue(""); log("Enter base name for TLD expansion...", theme.textMuted); return; }
      if (key === "v" && selected) {
        // Generate variations for selected domain
        const vars = generateVariations(selected.domain);
        log(`Generated ${vars.length} variations of ${selected.domain}`, theme.info);
        if (vars.length > 0) { processAllDomains(vars, "generated"); setShowGroups(true); }
        return;
      }
      if (key === "x" && !e.shift) { setInputMode("export"); setMode("input"); setInputValue(""); log("Enter export path (.csv or .json)...", theme.textMuted); return; }
      if (key === "d" && (!selected || e.shift) && !showPortfolio) { setInputMode("suggest"); setMode("input"); setInputValue(""); log("Enter keyword for domain suggestions...", theme.textMuted); return; }
    }

    // ── Input mode ──
    if (mode === "input") {
      if (key === "escape" && (inputMode === "snipe" || inputMode === "snipe-add")) {
        log("Cancelled — snipe list not changed", theme.textMuted);
        closePrompt();
        return;
      }
      if (key === "escape") { setMode(domains.length > 0 ? "done" : "idle"); return; }
      return;
    }

    // ── Overlay toggles (work in any non-input mode) ──

    // Toggle recon mode (already past input mode guard)
    if (key === "n" && !ctrl) {
      setReconMode((v) => {
        const newVal = !v;
        if (domains.length > 0) {
          log(newVal ? "Recon mode ON — press Enter on a domain to rescan with recon" : "Recon mode OFF (fast scan)", newVal ? theme.warning : theme.textMuted);
        } else {
          log(newVal ? "Recon mode ON — next scan will include security checks" : "Recon mode OFF (fast scan)", newVal ? theme.warning : theme.textMuted);
        }
        return newVal;
      });
      return;
    }

    // Snipe selected domain
    if (key === "z" && selected) { askForSnipe(selected); return; }

    // ── Navigation ──
    if (mode === "scanning" || mode === "done" || mode === "watching") {
      if (key === "up" || key === "k" || (ctrl && key === "p")) setSelectedIndex((i: number) => Math.max(0, i - 1));
      else if (key === "down" || key === "j" || (ctrl && key === "n")) setSelectedIndex((i: number) => Math.min(filteredDomains.length - 1, i + 1));
      else if (key === "pageup") setSelectedIndex((i: number) => Math.max(0, i - 10));
      else if (key === "pagedown") setSelectedIndex((i: number) => Math.min(filteredDomains.length - 1, i + 10));
      else if (key === "home") setSelectedIndex(0);
      else if (key === "g") {
        if (shouldShowGroups(filteredDomains)) {
          setShowGroups((v) => !v);
          log(showGroups ? "Flat list view" : "Grouped by base name", theme.textMuted);
        } else {
          log("Not enough domains to group", theme.textMuted);
        }
      }
      else if (key === "end") setSelectedIndex(Math.max(0, filteredDomains.length - 1));

      // History panel (global shortcut)
      else if (key === "h" && selected && !showActionMenu && !showPortfolio && !showHistory) {
        setShowHistory(true);
        setHistoryIndex(0);
      }

      // Register (Issue 5: feedback on all statuses)
      else if (key === "r" && selected) {
        if ((selected.status === "available" || selected.status === "expired") && registrarConfig?.apiKey) {
          confirmRegister([selected]);
        } else if (!registrarConfig?.apiKey) {
          log("No registrar configured. Set REGISTRAR_PROVIDER and its credentials in .env", theme.warning);
        } else {
          log(`Cannot register ${selected.domain} (status: ${selected.status})`, theme.warning);
        }
      }

      // Bulk register tagged
      else if (key === "a") {
        const tagged = domains.filter((d) => d.tagged && (d.status === "available" || d.status === "expired"));
        if (!registrarConfig?.apiKey) {
          log("No registrar configured", theme.warning);
        } else if (tagged.length === 0) {
          log("Tag domains with SPACE first, then a to bulk register", theme.warning);
        } else {
          confirmRegister(tagged);
        }
      }

      // Tag/untag
      else if (key === "space" && selected) {
        updateDomain(selected.domain, (d) => ({ ...d, tagged: !d.tagged }));
        setSelectedIndex((i: number) => Math.min(filteredDomains.length - 1, i + 1));
      }

      // Remove from the list: the tagged domains, or the selected one
      else if ((key === "backspace" || key === "delete") && !showPortfolio) {
        const tagged = domains.filter((d) => d.tagged);
        if (tagged.length > 0) confirmRemoveFromList(tagged, "tagged");
        else if (selected) removeFromList([selected]);
      }
      else if (key === "x" && e.shift && !showPortfolio) {
        if (filteredDomains.length > 0) confirmRemoveFromList(filteredDomains, filter.status === "all" ? "listed" : filter.status);
      }

      // Rescan the tagged domains, or all that are shown
      else if (key === "u" && !showPortfolio) {
        const tagged = domains.filter((d) => d.tagged);
        const names = (tagged.length > 0 ? tagged : filteredDomains).filter((d) => d.status !== "registering").map((d) => d.domain);
        if (processingRef.current) log("A scan is already running", theme.textMuted);
        else if (names.length > 0) {
          for (const name of names) clearCache(name);
          void processAllDomains(names, "refresh");
        }
      }

      // Filter: cycle status
      else if (key === "s") {
        setFilter((f: FilterConfig) => ({ ...f, status: nextStatus(f.status) }));
        setSelectedDomain(null); // the first one
      }

      // Sort: cycle field + order (o cycles: field asc -> field desc -> next field asc -> ...)
      else if (key === "o") {
        setFilter((f: FilterConfig) => {
          const fields: SortField[] = ["domain", "status", "score", "expiry", "price"];
          const currentIdx = fields.indexOf(f.sort);
          if (f.order === "asc") {
            // Switch to desc of same field
            return { ...f, order: "desc" as const };
          } else {
            // Move to next field, reset to asc
            const nextField = fields[(currentIdx + 1) % fields.length]!;
            return { ...f, sort: nextField, order: "asc" as const };
          }
        });
        setSelectedDomain(null); // the first one
      }

      // Watch mode
      else if (key === "w") {
        if (watcher?.running) {
          watcher.stop();
          setMode("done");
          log("Watch stopped", theme.warning);
        } else {
          const watchDomains = domains.filter((d) => d.tagged).map((d) => d.domain);
          if (watchDomains.length === 0) {
            log("Tag domains with SPACE first, then w to watch", theme.warning);
          } else {
            const w = new DomainWatcher({
              domains: watchDomains,
              intervalMs: 3600000,
              notify: true,
              onCheck: (domain, status) => log(`[watch] ${domain}: ${status}`, status === "available" ? theme.primary : theme.textMuted),
              onCycle: (cycle) => { setWatchCycle(cycle); log(`━━━ Watch cycle #${cycle} ━━━`, theme.info); },
              onAvailable: (domain) => log(`🔔 ${domain} is AVAILABLE!`, theme.primary),
              onNotifyError: (message) => log(message, theme.error),
            });
            setWatcher(w);
            w.start();
            setMode("watching");
            log(`Watching ${watchDomains.length} domains (1h interval)`, theme.info);
          }
        }
      }

      // Domain suggestions — scored, multi-TLD
      else if (key === "d" && selected) {
        const name = selected.domain.split(".")[0] || "";
        const existingDomains = new Set(domains.map((d) => d.domain));
        const suggestions = generateScoredSuggestions(name, ["com", "io", "dev", "app", "co"], 20);
        const newSuggestions = suggestions.filter((s) => !existingDomains.has(s.domain));
        if (newSuggestions.length > 0) {
          log(`Generated ${newSuggestions.length} suggestions from "${name}" (top: ${newSuggestions[0]!.domain} ${newSuggestions[0]!.grade})`, theme.info);
          processAllDomains(newSuggestions.map((s) => s.domain), "generated");
          setShowGroups(true);
        } else {
          log(`All suggestions for "${name}" already in list`, theme.textMuted);
        }
      }


      // Add to portfolio
      else if (key === "p" && selected) {
        try {
          addToPortfolio(selected.domain, {
            registrar: selected.whois?.registrar || selected.rdap?.registrar || "unknown",
            expiryDate: selected.whois?.expiryDate || selected.rdap?.expiryDate || "",
            purchaseDate: new Date().toISOString().split("T")[0],
          });
          log(`Added ${selected.domain} to portfolio`, theme.info);
        } catch (err: unknown) {
          log(`Portfolio: ${err instanceof Error ? err.message : "failed"}`, theme.error);
        }
      }

      // Clear cache for selected domain
      else if (key === "c" && selected) {
        const count = clearCache(selected.domain);
        log(`Cleared cache for ${selected.domain} (${count} entries)`, theme.info);
      }

      // Context menu
      else if (key === "return" && selected && mode !== "scanning" && !showPortfolio) {
        if (showActionMenu) {
          setShowActionMenu(false);
        } else {
          setShowActionMenu(true);
        }
      }

      // Show scan history for selected domain
      else if (key === "h" && selected) {
        const history = getScanHistory(selected.domain, 5);
        if (history.length > 0) {
          log(`─── History for ${selected.domain} ───`, theme.secondary);
          for (const h of history) {
            log(`  ${h.scanned_at} — ${h.status}${h.score ? ` (${h.score})` : ""}`, theme.textSecondary);
          }
        } else {
          log(`No scan history for ${selected.domain}`, theme.textMuted);
        }
      }

      // Load previous scan result
      else if (key === "l" && selected) {
        try {
          const prevScan = getLatestScan(selected.domain);
          if (prevScan) {
            // Replace the current entry with the historical scan
            updateDomain(selected.domain, (d) => ({ ...prevScan, tagged: d.tagged }));
            log(`Loaded last saved scan for ${selected.domain}`, theme.info);
          } else {
            log(`No saved scan history for ${selected.domain}`, theme.textMuted);
          }
        } catch {
          log("Could not load scan history", theme.error);
        }
      }
    }
  });

  // ─── Register ───────────────────────────────────────────

  const askToConfirm = (lines: string[], onYes: () => void, texts: Partial<Confirmation> = {}) => {
    pendingConfirmation.current = onYes;
    setConfirmation({ title: "CONFIRM PURCHASE", yes: "buy", cancelled: "Cancelled — nothing bought", ...texts, lines });
  };

  // ─── Remove from the list ───────────────────────────────

  const removeFromList = (entries: DomainEntry[]) => {
    if (processingRef.current) { log("Wait for the scan to finish, then remove domains", theme.textMuted); return; }
    const removed = new Set(entries.filter((d) => d.status !== "registering").map((d) => d.domain));
    if (removed.size < entries.length) log("A domain that is being registered stays in the list", theme.warning);
    if (removed.size === 0) return;
    const stays = (d: DomainEntry) => !removed.has(d.domain);
    const neighbour = filteredDomains.slice(selectedIndex).find(stays) ?? filteredDomains.slice(0, selectedIndex).findLast(stays);
    setSelectedDomain(neighbour?.domain ?? null);
    setDomains((prev) => prev.filter(stays));
    if (mode === "done" && !domains.some(stays)) setMode("idle");
    log(removed.size === 1 ? `Removed ${[...removed][0]} from the list` : `Removed ${removed.size} domains from the list`, theme.info);
    const sniped = getSnipeTargets().filter((s) => removed.has(s.domain)).length;
    if (sniped > 0) log(`${removed.size === 1 ? "It is" : `${sniped} of them are`} still on the snipe list (t)`, theme.textMuted);
  };

  const confirmRemoveFromList = (entries: DomainEntry[], which: string) => {
    if (processingRef.current) { log("Wait for the scan to finish, then remove domains", theme.textMuted); return; }
    const shown = entries.slice(0, 15).map((d) => `  ${d.domain}`);
    if (entries.length > shown.length) shown.push(`  … and ${entries.length - shown.length} more`);
    askToConfirm([
      `Remove ${entries.length} ${which} domain${entries.length > 1 ? "s" : ""} from the list?`,
      "",
      ...shown,
    ], () => removeFromList(entries), { title: "REMOVE FROM LIST", yes: "remove", cancelled: "Cancelled — nothing removed" });
  };

  const confirmRegister = (entries: DomainEntry[]) => {
    if (!registrarConfig?.apiKey) return;
    const priceOf = (d: DomainEntry) => d.registrarCheck?.price !== undefined
      ? formatPrice(d.registrarCheck.price, d.registrarCheck.currency)
      : "price unknown";
    const shown = entries.slice(0, 15).map((d) => `  ${d.domain} — ${priceOf(d)}`);
    if (entries.length > shown.length) shown.push(`  … and ${entries.length - shown.length} more`);
    askToConfirm([
      `Buy ${entries.length} domain${entries.length > 1 ? "s" : ""} via ${registrarLabel(registrarConfig)}?`,
      "",
      ...shown,
    ], () => {
      // The confirmed price is the limit: if it went up since, nothing is bought
      void Promise.all(entries.map((d) => handleRegister(d.domain, d.registrarCheck?.price))).then((results) => {
        const bought = results.filter((r) => r !== null);
        if (bought.length > 0) notifyFromHere(describeRegistered(bought, registrarLabel(registrarConfig)));
      });
    });
  };

  /** @returns null if the domain was not bought */
  const handleRegister = async (domain: string, maxPrice?: number): Promise<RegistrationResult | null> => {
    if (!registrarConfig?.apiKey) return null;
    const update = (change: Partial<DomainEntry>) => updateDomain(domain, (d) => ({ ...d, ...change }));
    const previousStatus = domains.find((d) => d.domain === domain)?.status ?? "available";
    log(`Registering ${domain}...`, theme.info);
    update({ status: "registering" });
    const result = await registerDomain(domain, registrarConfig, { maxPrice });
    update({ status: result.success ? "registered" : previousStatus, registration: result });
    log(result.success ? `★ ${result.message}` : `FAIL ${domain}: ${result.error}`, result.success ? theme.secondary : theme.error);
    return result.success ? result : null;
  };

  // ─── Snipe ──────────────────────────────────────────────

  const askForSnipe = (entry: DomainEntry) => {
    if (entry.status === "available") {
      log(`${entry.domain} is already available — press r to register now`, theme.primary);
    } else if (entry.status !== "taken" && entry.status !== "expired") {
      log(`Cannot snipe ${entry.domain} (status: ${entry.status})`, theme.textMuted);
    } else if (processingRef.current) {
      log("Wait for the scan to finish, then press z again", theme.textMuted);
    } else {
      askForMaxPrice({
        domain: entry.domain,
        currency: entry.registrarCheck?.currency,
        expiryDate: entry.whois?.expiryDate || undefined,
        expired: entry.status === "expired",
      });
    }
  };

  const openPrompt = (type: "snipe" | "snipe-add", value = "") => {
    if (mode !== "input") modeBeforePrompt.current = mode;
    setInputMode(type);
    setInputValue(value);
    setMode("input");
  };

  const closePrompt = () => {
    setMode(modeBeforePrompt.current);
    snipePrompt.current = null;
  };

  const askForMaxPrice = (prompt: SnipePrompt) => {
    const current = getSnipeTargets().find((t) => t.domain === prompt.domain);
    if (current) log(`${prompt.domain} is already on the snipe list — change its price limit, or Esc to keep it`, theme.textMuted);
    // It was looked up when it was added
    snipePrompt.current = current ? { ...prompt, unknown: false } : prompt;
    openPrompt("snipe", current?.maxPrice ? String(current.maxPrice) : "");
  };

  /** The domain typed in the snipe list */
  const submitNewSnipe = (value: string) => {
    const [domain, ...more] = sanitizeDomainList(value.split(/[\s,]+/));
    if (!domain) log("That is not a domain — try again, or Esc to cancel", theme.error);
    else if (more.length > 0) log("One domain at a time, because each has its own price limit", theme.error);
    else askForMaxPrice({ domain, unknown: true });
  };

  const changeSnipe = (snipe: SnipeTarget) => {
    if (snipe.status === "registered") log(`${snipe.domain} has already been bought`, theme.textMuted);
    else if (processingRef.current) log("Wait for the scan to finish, then press Enter again", theme.textMuted);
    else askForMaxPrice({ domain: snipe.domain });
  };

  const confirmRemoveSnipe = (snipe: SnipeTarget) => {
    const active = isActiveSnipe(snipe);
    askToConfirm([
      `Remove ${snipe.domain} from the snipe list?`,
      "",
      active ? "  It is no longer watched, and not bought when it becomes free." : "  This only clears the entry. Nothing changes at the registrar.",
      ...(snipe.status === "registering" ? ["  The engine is trying to buy it right now. An order that is already on its way still counts."] : []),
    ], () => {
      const index = snipes.indexOf(snipe);
      setSelectedSnipeDomain((snipes[index + 1] ?? snipes[index - 1])?.domain ?? null);
      cancelSnipe(snipe.domain);
      log(`Removed ${snipe.domain} from the snipe list`, theme.info);
    }, { title: "REMOVE FROM SNIPE LIST", yes: "remove", cancelled: "Cancelled — snipe list not changed" });
  };

  const submitSnipe = (value: string) => {
    const prompt = snipePrompt.current;
    if (!prompt) return;
    let maxPrice: number | null = null;
    try {
      if (value) maxPrice = parseMaxPrice(value);
    } catch (err: unknown) {
      log(`${err instanceof Error ? err.message : "Invalid price"} — try again, or Esc to cancel`, theme.error);
      return;
    }
    const { domain, currency } = prompt;
    const limit = maxPrice === null ? "without a price limit" : `for up to ${currency ? formatPrice(maxPrice, currency) : maxPrice.toFixed(2)}`;
    const save = (expiryDate?: string) => {
      snipeDomain(domain, { expiryDate, maxPrice });
      setSelectedSnipeDomain(domain);
      log(`Sniping ${domain} ${limit}`, theme.warning);
      if (!showSnipes) log("The snipe engine buys it. Press t for the snipe list", theme.textDisabled);
    };
    closePrompt();

    if (prompt.unknown) {
      log(`Looking up ${domain}...`, theme.info);
      void whoisLookup(domain).then((whois) => {
        if (whois.available && !whois.error) {
          log(`${domain} is free right now, so it was not added. Press / to scan it and r to buy it`, theme.primary);
          return;
        }
        if (whois.error) log(`${domain} could not be looked up (${whois.error}). The engine keeps trying`, theme.warning);
        save(whois.expiryDate ?? undefined);
      }).catch((err: unknown) => log(`${domain} was not added: ${err instanceof Error ? err.message : "unknown error"}`, theme.error));
      return;
    }
    save(prompt.expiryDate);

    // An expired domain can drop soon. Drop catch watches it from here, without the engine.
    if (!prompt.expired || !registrarConfig?.apiKey) return;
    askToConfirm([
      `Also watch ${domain} from this window, if the snipe engine is not running?`,
      "",
      `  Checks every 30s for up to 24h, then buys ${limit}`,
      `  via ${registrarLabel(registrarConfig)} without asking again.`,
    ], () => {
      const catcher = createDropCatcher({
        domain,
        registrarConfig,
        maxPrice: maxPrice ?? undefined,
        pollIntervalMs: 30000,
        maxAttempts: 2880,
        onStatus: (status: DropCatchStatus) => log(formatDropCatchStatus(status), status.phase === "success" ? theme.primary : status.phase === "failed" ? theme.error : theme.info),
        onSuccess: (d: string) => log(`DROP CAUGHT: ${d}!`, theme.primary),
        onFailed: (d: string, err: string) => log(`Drop catch failed for ${d}: ${err}`, theme.error),
        onNotifyError: (message: string) => log(message, theme.error),
      });
      void catcher.start();
      log(`Drop catch started for ${domain} (polling every 30s)`, theme.info);
    });
  };

  // ─── Submit handler ─────────────────────────────────────

  const handleSubmit = (value: string) => {
    const v = value.trim();
    if (inputMode === "snipe") { submitSnipe(v); return; }
    if (!v) return;
    if (inputMode === "snipe-add") { submitNewSnipe(v); return; }

    if (inputMode === "file") {
      try {
        const filePath = safePath(v, [process.cwd()]);
        if (existsSync(filePath)) {
          const content = readFileSync(filePath, "utf-8");
          const list = parseDomainList(content);
          if (list.length > 0) { log(`Loaded ${list.length} domains from ${filePath}`, theme.info); processAllDomains(list, "entered"); }
          else log("No valid domains in file", theme.warning);
        } else { log("File not found: " + filePath, theme.error); setMode(domains.length > 0 ? "done" : "idle"); }
      } catch (err: unknown) {
        log(`Path error: ${err instanceof Error ? err.message : "invalid path"}`, theme.error);
        setMode(domains.length > 0 ? "done" : "idle");
      }
    } else if (inputMode === "expand") {
      const expanded = expandTlds(v, "popular");
      log(`Expanded "${v}" into ${expanded.length} TLD variants`, theme.info);
      if (expanded.length > 0) { processAllDomains(expanded, "generated"); setShowGroups(true); }
      else { setMode(domains.length > 0 ? "done" : "idle"); }
    } else if (inputMode === "export") {
      try {
        const path = v.endsWith(".json") ? exportToJSON(domains, v) : exportToCSV(domains, v);
        log(`Exported ${domains.length} domains to ${path}`, theme.primary);
      } catch (err: unknown) { log(`Export failed: ${err instanceof Error ? err.message : "unknown"}`, theme.error); }
      setMode("done");
    } else if (inputMode === "suggest") {
      const suggestions = generateScoredSuggestions(v, ["com", "io", "dev", "app", "co"], 20);
      if (suggestions.length > 0) {
        const existingDomains = new Set(domains.map((d) => d.domain));
        const newSuggestions = suggestions.filter((s) => !existingDomains.has(s.domain));
        if (newSuggestions.length > 0) {
          log(`Generated ${newSuggestions.length} suggestions for "${v}" (top: ${newSuggestions[0]!.domain} ${newSuggestions[0]!.grade})`, theme.info);
          processAllDomains(newSuggestions.map((s) => s.domain), "generated");
          setShowGroups(true);
        } else {
          log(`All suggestions for "${v}" already in list`, theme.textMuted);
          setMode(domains.length > 0 ? "done" : "idle");
        }
      } else {
        log("No suggestions generated", theme.warning);
        setMode(domains.length > 0 ? "done" : "idle");
      }
    } else if (inputMode === "domain") {
      if (existsSync(v)) {
        const content = readFileSync(v, "utf-8");
        const list = parseDomainList(content);
        if (list.length > 0) { log(`Loaded ${list.length} from ${v}`, theme.info); processAllDomains(list, "entered"); }
      } else {
        const list = v.split(/[,\s]+/).map((d: string) => d.trim().toLowerCase()).filter(Boolean);

        // Auto-detect and warn about TLD typos
        const corrected: string[] = [];
        for (const d of list) {
          const suggestion = detectTldTypo(d);
          if (suggestion && autoRegister) {
            log(`"${d}" — did you mean "${suggestion}"? Not corrected because of --auto-register`, theme.warning);
            corrected.push(d);
          } else if (suggestion) {
            log(`Auto-corrected: "${d}" → "${suggestion}"`, theme.warning);
            corrected.push(suggestion);
          } else {
            corrected.push(d);
          }
        }

        const validated = sanitizeDomainList(corrected);
        const unique = [...new Set(validated)];
        if (unique.length > 0) processAllDomains(unique, "entered");
        else log("No valid domains entered", theme.warning);
      }
    }
  };

  // ─── Stats ──────────────────────────────────────────────

  const stats = useMemo(() => {
    const s = { total: domains.length, available: 0, expired: 0, taken: 0, checking: 0, registered: 0, errors: 0, tagged: 0 };
    for (const d of domains) {
      if (d.status === "available") s.available++;
      else if (d.status === "expired") s.expired++;
      else if (d.status === "taken") s.taken++;
      else if (d.status === "checking" || d.status === "pending" || d.status === "registering") s.checking++;
      else if (d.status === "registered") s.registered++;
      else if (d.status === "error") s.errors++;
      if (d.tagged) s.tagged++;
    }
    return s;
  }, [domains]);

  // Memoize scores (Issue 12: avoid recalculating per render)
  const domainScores = useMemo(() => {
    const map = new Map<string, { score: ReturnType<typeof scoreDomain>; grade: ReturnType<typeof scoreGrade> }>();
    for (const d of domains) {
      const s = scoreDomain(d.domain);
      map.set(d.domain, { score: s, grade: scoreGrade(s.total) });
    }
    return map;
  }, [domains]);

  const selectedScoreData = selected ? domainScores.get(selected.domain) : null;
  const score = selectedScoreData?.score ?? null;
  const grade = selectedScoreData?.grade ?? null;

  // ─── Layout ─────────────────────────────────────────────

  const sidebarW = Math.max(32, Math.min(48, Math.floor(width * 0.42)));
  const hLine = (w: number) => "─".repeat(Math.max(1, w - 2));
  const dLine = (w: number) => "═".repeat(Math.max(1, w - 2));
  const logPanelH = Math.max(4, Math.floor((height - 5) * 0.28));

  const inputLabel = inputMode === "snipe" ? `MAX PRICE FOR ${snipePrompt.current?.domain ?? ""}` : inputMode === "snipe-add" ? "ADD TO SNIPE LIST" : inputMode === "suggest" ? "SUGGEST" : inputMode === "file" ? "FILE" : inputMode === "expand" ? "EXPAND" : inputMode === "export" ? "EXPORT" : "SCAN";
  const inputPlaceholder = inputMode === "snipe" ? "e.g. 50 (empty: no limit, Esc: cancel)" : inputMode === "snipe-add" ? "example.com" : inputMode === "suggest" ? "Enter a keyword (e.g., startup, cloud)" : inputMode === "file" ? "/path/to/domains.txt" : inputMode === "expand" ? "coolstartup" : inputMode === "export" ? "results.csv or results.json" : "domains or /path/to/file";

  // ─── Render ─────────────────────────────────────────────

  return (
    <box width={width} height={height} backgroundColor={theme.background} flexDirection="column">

      {/* ═══ HEADER ═══ */}
      <box flexShrink={0} flexDirection="column">
        <box flexDirection="row" justifyContent="space-between" paddingLeft={1} paddingRight={1}>
          <box flexDirection="row" gap={1}>
            <box backgroundColor={theme.primary}><text content=" ◆ DOMAIN SNIPER " fg={theme.background} /></box>
            <box backgroundColor={
              mode === "scanning" ? theme.warning : mode === "watching" ? theme.accent : mode === "done" ? theme.primary : mode === "input" ? theme.info : theme.textDisabled
            }><text content={
              mode === "scanning" ? (scanProgress ? ` ${scanProgress.current}/${scanProgress.total} ` : " SCANNING ") : mode === "watching" ? ` WATCH #${watchCycle} ` : mode === "done" ? " READY " : mode === "input" ? ` ${inputLabel} ` : " IDLE "
            } fg={theme.background} /></box>
            {filter.status !== "all" && (
              <box backgroundColor={theme.secondaryDim}><text content={` ${filter.status.toUpperCase()} `} fg={theme.secondary} /></box>
            )}
            {filter.sort !== "domain" && (
              <box backgroundColor={theme.accentDim}><text content={` ↕${filter.sort} `} fg={theme.accent} /></box>
            )}
            {reconMode && (
              <box backgroundColor={theme.errorDim}><text content=" RECON " fg={theme.error} /></box>
            )}
          </box>
          <box flexDirection="row" gap={2}>
            {stats.total > 0 && (
              <box flexDirection="row" gap={1}>
                <text content={`${stats.available}`} fg={theme.primary} />
                <text content="avl" fg={theme.textDisabled} />
                <text content={`${stats.expired}`} fg={theme.pending} />
                <text content="exp" fg={theme.textDisabled} />
                <text content={`${stats.taken}`} fg={theme.error} />
                <text content="tkn" fg={theme.textDisabled} />
                {stats.tagged > 0 && (<><text content={`${stats.tagged}`} fg={theme.info} /><text content="tag" fg={theme.textDisabled} /></>)}
              </box>
            )}
            {registrarConfig?.apiKey ? (
              <text content={`● ${registrarLabel(registrarConfig)}`} fg={theme.secondary} />
            ) : (
              <text content="○ whois" fg={theme.textDisabled} />
            )}
            {(() => {
              try {
                const targets = getSnipeTargets();
                return targets.length > 0 ? (
                  <text content={`⊕ ${targets.length} sniping`} fg={theme.warning} />
                ) : null;
              } catch { return null; }
            })()}
          </box>
        </box>
        <text content={dLine(width)} fg={theme.border} paddingLeft={1} />
      </box>

      {/* ═══ BODY ═══ */}
      <box flexGrow={1} flexDirection="row" minHeight={0}>
      {confirmation ? (
        <box flexGrow={1} flexDirection="column" minHeight={0} paddingLeft={4} paddingTop={2}>
          <text content={confirmation.title} fg={theme.warning} />
          <text content="" />
          {confirmation.lines.map((line, i) => (<text key={i} content={line} fg={theme.text} />))}
          <text content="" />
          <text content={`y = ${confirmation.yes}    any other key = cancel`} fg={theme.warning} />
        </box>
      ) : showSnipes && !showHelp ? (
        <SnipeList snipes={snipes} selected={selectedSnipe} onSelect={setSelectedSnipeDomain} logs={logs} width={width} height={height} />
      ) : showPortfolio ? (
        <box flexGrow={1} flexDirection="column" paddingLeft={2} paddingRight={2} minHeight={0}>
          <scrollbox flexGrow={1} minHeight={0} scrollbarOptions={{ visible: true }}>
            {(() => {
              const dash = getPortfolioDashboard();
              const calendar = generateRenewalCalendar(6);
              const annualCost = estimateAnnualRenewalCost();
              const alerts = getUnacknowledgedAlerts();
              const monthly = getMonthlyReport(6);

              return (
                <box flexDirection="column" gap={0}>
                  {/* Header */}
                  <box flexDirection="row" gap={2} paddingTop={1}>
                    <box backgroundColor={theme.primary}><text content=" PORTFOLIO DASHBOARD " fg={theme.background} /></box>
                    <text content={`${dash.totalDomains} domains`} fg={theme.text} />
                    <text content={`$${dash.totalValue.toFixed(0)} value`} fg={theme.primary} />
                    <text content="(Press b to close)" fg={theme.textDisabled} />
                  </box>

                  <text content="" />

                  {/* Summary cards row */}
                  <box flexDirection="row" gap={3}>
                    <box flexDirection="column">
                      <text content="FINANCIALS" fg={theme.secondary} />
                      <text content={`  Costs:   $${dash.totalCosts.toFixed(2)}`} fg={theme.error} />
                      <text content={`  Revenue: $${dash.totalRevenue.toFixed(2)}`} fg={theme.primary} />
                      <text content={`  Profit:  $${dash.totalProfit.toFixed(2)}`} fg={dash.totalProfit >= 0 ? theme.primary : theme.error} />
                      <text content={`  Annual renewals: ~$${annualCost.toFixed(0)}`} fg={theme.textMuted} />
                    </box>
                    <box flexDirection="column">
                      <text content="STATUS" fg={theme.secondary} />
                      {Object.entries(dash.byStatus).map(([status, count]) => (
                        <text key={status} content={`  ${status}: ${count}`} fg={theme.textSecondary} />
                      ))}
                    </box>
                    <box flexDirection="column">
                      <text content="CATEGORIES" fg={theme.secondary} />
                      {Object.entries(dash.byCategory).map(([cat, count]) => (
                        <text key={cat} content={`  ${cat}: ${count}`} fg={theme.textSecondary} />
                      ))}
                    </box>
                  </box>

                  <text content="" />

                  {/* Alerts */}
                  {alerts.length > 0 && (
                    <box flexDirection="column">
                      <text content={`ALERTS (${alerts.length})`} fg={theme.warning} />
                      {alerts.slice(0, 5).map((a) => (
                        <text key={a.id} content={`  ${a.severity === "critical" ? "!!" : a.severity === "warning" ? "! " : "· "} ${a.domain}: ${a.message}`} fg={a.severity === "critical" ? theme.error : a.severity === "warning" ? theme.warning : theme.textSecondary} />
                      ))}
                      {alerts.length > 5 && <text content={`  +${alerts.length - 5} more`} fg={theme.textDisabled} />}
                    </box>
                  )}

                  <text content="" />

                  {/* Renewal Calendar */}
                  {calendar.length > 0 && (
                    <box flexDirection="column">
                      <text content="UPCOMING RENEWALS" fg={theme.secondary} />
                      {calendar.slice(0, 8).map((r) => (
                        <box key={r.domain} flexDirection="row" gap={2}>
                          <text content={`  ${pad(r.domain, 30)}`} fg={r.daysLeft <= 7 ? theme.error : r.daysLeft <= 30 ? theme.warning : theme.text} />
                          <text content={`${r.daysLeft}d`} fg={r.daysLeft <= 7 ? theme.error : r.daysLeft <= 30 ? theme.warning : theme.textMuted} />
                          <text content={`$${r.renewalPrice}`} fg={theme.textDisabled} />
                          {r.autoRenew && <text content="auto" fg={theme.primary} />}
                        </box>
                      ))}
                    </box>
                  )}

                  <text content="" />

                  {/* Top valued domains */}
                  {dash.topValueDomains.length > 0 && (
                    <box flexDirection="column">
                      <text content="TOP VALUED DOMAINS" fg={theme.secondary} />
                      {dash.topValueDomains.map((d) => (
                        <text key={d.domain} content={`  ${pad(d.domain, 30)} $${d.estimated_value.toFixed(0)}`} fg={theme.text} />
                      ))}
                    </box>
                  )}

                  <text content="" />

                  {/* Monthly P&L */}
                  {monthly.length > 0 && (
                    <box flexDirection="column">
                      <text content="MONTHLY P&L" fg={theme.secondary} />
                      {monthly.map((m) => (
                        <box key={m.month} flexDirection="row" gap={2}>
                          <text content={`  ${m.month}`} fg={theme.textMuted} />
                          <text content={`-$${m.costs.toFixed(0)}`} fg={theme.error} />
                          <text content={`+$${m.revenue.toFixed(0)}`} fg={theme.primary} />
                          <text content={`= $${m.profit.toFixed(0)}`} fg={m.profit >= 0 ? theme.primary : theme.error} />
                        </box>
                      ))}
                    </box>
                  )}

                  <text content="" />

                  {/* Recent transactions */}
                  {dash.recentTransactions.length > 0 && (
                    <box flexDirection="column">
                      <text content="RECENT TRANSACTIONS" fg={theme.secondary} />
                      {dash.recentTransactions.map((t, i) => (
                        <text key={i} content={`  ${t.date}  ${pad(t.type, 18)} ${t.amount >= 0 ? "+" : ""}$${t.amount.toFixed(2)}  ${t.domain}`} fg={theme.textSecondary} />
                      ))}
                    </box>
                  )}

                  {/* Pipeline count */}
                  {dash.pipelineCount > 0 && (
                    <>
                      <text content="" />
                      <text content={`PIPELINE: ${dash.pipelineCount} domain(s) being tracked`} fg={theme.info} />
                    </>
                  )}
                </box>
              );
            })()}
          </scrollbox>
        </box>
      ) : (
        <>
        {/* ─── LEFT PANEL ─── */}
        <box width={sidebarW} flexDirection="column" minHeight={0}>
          <box flexDirection="row" justifyContent="space-between" paddingLeft={1} paddingRight={1} flexShrink={0}>
            <box flexDirection="row" gap={1}>
              <text content={` TARGETS ${filteredDomains.length !== stats.total ? `(${filteredDomains.length}/${stats.total})` : stats.total > 0 ? `(${stats.total})` : ""}`} fg={theme.primary} />
              {showGroups && <text content="grouped" fg={theme.textDisabled} />}
            </box>
            {stats.checking > 0 && <text content={`◆ ${stats.checking}`} fg={theme.warning} />}
          </box>
          <text content={hLine(sidebarW)} fg={theme.borderSubtle} paddingLeft={1} />

          {filteredDomains.length > 0 ? (
            <scrollbox ref={listRef} flexGrow={1} paddingLeft={1} minHeight={0} scrollbarOptions={{ visible: true }}>
              {showGroups && domainGroups ? (
                <>
                  {domainGroups.map((group) => (
                    <box key={group.baseName} flexDirection="column">
                      {group.total >= 2 && (
                        <box flexDirection="row" gap={1} paddingTop={1}>
                          <text content={`▸ ${group.baseName}`} fg={theme.secondary} />
                          <text content={`(${group.available > 0 ? `${group.available} avail` : ""}${group.expired > 0 ? ` ${group.expired} exp` : ""}${group.taken > 0 ? ` ${group.taken} tkn` : ""})`} fg={theme.textDisabled} />
                        </box>
                      )}
                      {group.domains.map((domainName) => {
                        const entry = filteredDomains.find((d) => d.domain === domainName);
                        if (!entry) return null;
                        const i = filteredDomains.indexOf(entry);
                        const active = selectedIndex === i;
                        const ss = statusStyle(entry.status);
                        const cached = domainScores.get(entry.domain);
                        return (
                          <box key={entry.domain} id={`row-${entry.domain}`} flexDirection="row" backgroundColor={active ? theme.primaryDim : "transparent"} paddingLeft={group.total >= 2 ? 2 : 1} gap={1}
                            onMouseDown={() => setSelectedIndex(i)}>
                            <text content={entry.tagged ? "◉" : " "} fg={entry.tagged ? theme.info : "transparent"} />
                            <text content={ss.icon} fg={ss.fg} />
                            <text content={entry.domain} fg={active ? theme.text : theme.textSecondary} />
                            <box flexGrow={1} />
                            {cached && <text content={cached.grade.grade} fg={cached.grade.color} />}
                            {entry.status === "checking" && <text content="···" fg={theme.warning} />}
                          </box>
                        );
                      })}
                    </box>
                  ))}
                </>
              ) : (
                <>
                  {filteredDomains.map((entry: DomainEntry, i: number) => {
                    const active = selectedIndex === i;
                    const ss = statusStyle(entry.status);
                    const cached = domainScores.get(entry.domain);
                    const gr = cached?.grade ?? scoreGrade(0);
                    return (
                      <box key={entry.domain} id={`row-${entry.domain}`} flexDirection="row" backgroundColor={active ? theme.primaryDim : "transparent"} paddingLeft={1} gap={1} onMouseDown={() => setSelectedIndex(i)}>
                        <text content={entry.tagged ? "◉" : " "} fg={entry.tagged ? theme.info : "transparent"} />
                        <text content={ss.icon} fg={ss.fg} />
                        <text content={entry.domain} fg={active ? theme.text : theme.textSecondary} />
                        <box flexGrow={1} />
                        <text content={gr.grade} fg={gr.color} />
                        {entry.status === "checking" && <text content="···" fg={theme.warning} />}
                      </box>
                    );
                  })}
                </>
              )}
            </scrollbox>
          ) : (
            <box flexGrow={1} alignItems="center" justifyContent="center" minHeight={0}>
              <text content={domains.length > 0 ? "No matches" : "No targets"} fg={theme.textDisabled} />
            </box>
          )}

          {/* LOG */}
          <text content={hLine(sidebarW)} fg={theme.borderSubtle} paddingLeft={1} />
          <box flexDirection="row" paddingLeft={1} flexShrink={0}>
            <text content=" LOG" fg={theme.textMuted} />
          </box>
          <scrollbox height={logPanelH} paddingLeft={1} minHeight={0} scrollbarOptions={{ visible: false }} stickyScroll stickyStart="bottom">
            {logs.map((l) => (
              <box key={l.id} flexDirection="row" gap={1}>
                <text content={l.time} fg={theme.textDisabled} />
                <text content={l.msg} fg={l.fg} />
              </box>
            ))}
          </scrollbox>
        </box>

        {/* ─── DIVIDER ─── */}
        <box width={1}><text content={"┃\n".repeat(Math.max(1, height - 5))} fg={theme.border} /></box>

        {/* ─── RIGHT PANEL: INTEL ─── */}
        <box flexGrow={1} flexDirection="column" minHeight={0}>
          <box flexDirection="row" justifyContent="space-between" paddingLeft={1} paddingRight={1} flexShrink={0}>
            <text content=" INTEL" fg={theme.primary} />
            {selected && <text content={selected.domain} fg={theme.text} />}
          </box>
          {/* Tab bar (Issue 1) */}
          {selected && !showHelp && (
            <box flexDirection="row" paddingLeft={1} gap={1} flexShrink={0}>
              {(["overview", "dns", "security", "recon"] as IntelTab[]).map((tab) => (
                <box key={tab} backgroundColor={intelTab === tab ? theme.primaryDim : "transparent"} onMouseDown={() => setIntelTab(tab)}>
                  <text content={` ${tab.toUpperCase()} `} fg={intelTab === tab ? theme.primary : theme.textDisabled} />
                </box>
              ))}
            </box>
          )}
          <text content={hLine(width - sidebarW)} fg={theme.borderSubtle} paddingLeft={1} />

          {/* ─── Help overlay ─── */}
          {showHelp ? (
            <scrollbox flexGrow={1} paddingLeft={2} paddingRight={2} minHeight={0} scrollbarOptions={{ visible: false }}>
              <box flexDirection="column" gap={0} paddingTop={1}>
                <text content="GLOBAL SHORTCUTS" fg={theme.primary} />
                <text content="" />
                <text content="  /  i          Scan domains" fg={theme.textSecondary} />
                <text content="  f             Load from file" fg={theme.textSecondary} />
                <text content="  e             TLD expansion" fg={theme.textSecondary} />
                <text content="  Shift+D       Suggest domains from keyword" fg={theme.textSecondary} />
                <text content="  Space         Tag / untag" fg={theme.textSecondary} />
                <text content="  Tab           Cycle intel tabs" fg={theme.textSecondary} />
                <text content="  n             Toggle recon mode" fg={theme.textSecondary} />
                <text content="  b             Portfolio dashboard" fg={theme.textSecondary} />
                <text content="  t             Snipe list: see, add, change and remove" fg={theme.textSecondary} />
                <text content="  s             Cycle status filter" fg={theme.textSecondary} />
                <text content="  o             Cycle sort" fg={theme.textSecondary} />
                <text content="  g             Toggle group view" fg={theme.textSecondary} />
                <text content="  q             Quit" fg={theme.textSecondary} />
                <text content="  ?             This help" fg={theme.textSecondary} />
                <text content="" />
                <text content="DOMAIN ACTIONS (Enter to open menu)" fg={theme.primary} />
                <text content="" />
                <text content="  r             Register (asks first)" fg={theme.textSecondary} />
                <text content="  z             Snipe" fg={theme.textSecondary} />
                <text content="  p             Add to portfolio" fg={theme.textSecondary} />
                <text content="  d             Suggest similar" fg={theme.textSecondary} />
                <text content="  v             Variations" fg={theme.textSecondary} />
                <text content="  w             Tag for watch" fg={theme.textSecondary} />
                <text content="  h             History timeline (with deltas)" fg={theme.textSecondary} />
                <text content="  c             Clear cache" fg={theme.textSecondary} />
                <text content="  x             Export" fg={theme.textSecondary} />
                <text content="  Enter         Rescan" fg={theme.textSecondary} />
                <text content="" />
                <text content="Navigation" fg={theme.secondary} />
                <text content="  ↑/k  ↓/j     Move selection" fg={theme.textSecondary} />
                <text content="  PgUp PgDn     Jump 10" fg={theme.textSecondary} />
                <text content="  Home          First     End   Last" fg={theme.textSecondary} />
                <text content="" />
                <text content="List (stays until you remove domains)" fg={theme.secondary} />
                <text content="  Backspace     Remove the selected domain, or all tagged" fg={theme.textSecondary} />
                <text content="  Shift+X       Remove all shown (filter with s first)" fg={theme.textSecondary} />
                <text content="  u             Rescan all shown, or all tagged" fg={theme.textSecondary} />
                <text content="  a             Bulk register tagged (asks first)" fg={theme.textSecondary} />
              </box>
            </scrollbox>
          ) : showHistory && selected ? (
            <scrollbox flexGrow={1} paddingLeft={1} paddingRight={1} minHeight={0} scrollbarOptions={{ visible: true }}>
              {(() => {
                const timeline = getTimeline(selected.domain, 20);
                const maxIdx = Math.max(0, timeline.entries.length - 1);
                const safeIdx = Math.min(historyIndex, maxIdx);

                return (
                  <box flexDirection="column" gap={0} paddingTop={1}>
                    {/* Header */}
                    <box flexDirection="row" gap={2} paddingLeft={1}>
                      <text content="HISTORY" fg={theme.secondary} />
                      <text content={selected.domain} fg={theme.text} />
                      <text content={`(${timeline.totalScans} scans)`} fg={theme.textDisabled} />
                    </box>

                    {timeline.firstSeen && (
                      <box flexDirection="row" gap={2} paddingLeft={1}>
                        <text content={`First: ${timeline.firstSeen}`} fg={theme.textDisabled} />
                        <text content={`Latest: ${timeline.lastSeen}`} fg={theme.textDisabled} />
                      </box>
                    )}

                    <text content="" />

                    {/* Status changes summary */}
                    {timeline.statusChanges.length > 0 && (
                      <box flexDirection="column" paddingLeft={1}>
                        <text content="STATUS CHANGES" fg={theme.warning} />
                        {timeline.statusChanges.map((sc, i) => (
                          <box key={i} flexDirection="row" gap={1} paddingLeft={1}>
                            <text content={sc.from} fg={theme.error} />
                            <text content={"\u2192"} fg={theme.textDisabled} />
                            <text content={sc.to} fg={theme.primary} />
                            <text content={sc.at} fg={theme.textDisabled} />
                          </box>
                        ))}
                        <text content="" />
                      </box>
                    )}

                    {/* Timeline entries */}
                    <text content="  SCANS (Enter to load, Esc to close)" fg={theme.textMuted} paddingLeft={1} />
                    <text content="" />

                    {timeline.entries.length === 0 ? (
                      <box paddingLeft={2} paddingTop={1}>
                        <text content="No scan history for this domain" fg={theme.textDisabled} />
                        <text content="Scan this domain first to build history" fg={theme.textDisabled} />
                      </box>
                    ) : (
                      timeline.entries.map((entry, i) => {
                        const active = safeIdx === i;
                        const statusColor = entry.status === "available" ? theme.primary : entry.status === "expired" ? theme.warning : entry.status === "error" ? theme.error : theme.textSecondary;
                        const deltas = i < timeline.deltas.length ? timeline.deltas[i]! : [];

                        return (
                          <box key={entry.id} flexDirection="column">
                            {/* Scan entry row */}
                            <box flexDirection="row" gap={1} paddingLeft={1} backgroundColor={active ? theme.primaryDim : "transparent"}>
                              <text content={active ? "\u25b8" : " "} fg={theme.primary} />
                              <text content={entry.scannedAt} fg={active ? theme.text : theme.textDisabled} />
                              <text content={entry.status} fg={statusColor} />
                              {entry.score !== null && <text content={`(${entry.score})`} fg={theme.textDisabled} />}
                            </box>

                            {/* Deltas (changes from this scan to the next) */}
                            {deltas.length > 0 && (
                              <box flexDirection="column" paddingLeft={3}>
                                {deltas.map((d, j) => (
                                  <box key={j} flexDirection="row" gap={1}>
                                    <text content={d.severity === "critical" ? "!!" : d.severity === "warning" ? " !" : "  "} fg={d.severity === "critical" ? theme.error : d.severity === "warning" ? theme.warning : theme.textDisabled} />
                                    <text content={d.field} fg={theme.textMuted} />
                                    <text content={d.from} fg={theme.error} />
                                    <text content={"\u2192"} fg={theme.textDisabled} />
                                    <text content={d.to} fg={theme.primary} />
                                  </box>
                                ))}
                              </box>
                            )}
                          </box>
                        );
                      })
                    )}
                  </box>
                );
              })()}
            </scrollbox>
          ) : showActionMenu && selected ? (
            <box flexGrow={1} paddingLeft={2} paddingTop={1} minHeight={0} flexDirection="column">
              {/* Menu header */}
              <box flexDirection="row" gap={1}>
                <text content={selected.domain} fg={theme.text} />
                <text content={`(${statusStyle(selected.status).label})`} fg={statusStyle(selected.status).fg} />
              </box>
              <text content="" />

              {/* Available actions — context-dependent */}
              {(selected.status === "available" || selected.status === "expired") && registrarConfig?.apiKey && (
                <box flexDirection="row" gap={1} paddingLeft={1}>
                  <box backgroundColor={theme.primaryDim}><text content=" r " fg={theme.primary} /></box>
                  <text content="Register this domain" fg={theme.textSecondary} />
                </box>
              )}

              {(selected.status === "taken" || selected.status === "expired") && (
                <box flexDirection="row" gap={1} paddingLeft={1}>
                  <box backgroundColor={theme.warningDim}><text content=" z " fg={theme.warning} /></box>
                  <text content="Snipe (auto-register when it drops)" fg={theme.textSecondary} />
                </box>
              )}

              <box flexDirection="row" gap={1} paddingLeft={1}>
                <box backgroundColor={theme.secondaryDim}><text content=" p " fg={theme.secondary} /></box>
                <text content="Add to portfolio" fg={theme.textSecondary} />
              </box>

              <box flexDirection="row" gap={1} paddingLeft={1}>
                <box backgroundColor={theme.infoDim}><text content=" d " fg={theme.info} /></box>
                <text content="Suggest similar domains" fg={theme.textSecondary} />
              </box>

              <box flexDirection="row" gap={1} paddingLeft={1}>
                <box backgroundColor={theme.infoDim}><text content=" v " fg={theme.info} /></box>
                <text content="Generate variations" fg={theme.textSecondary} />
              </box>

              <box flexDirection="row" gap={1} paddingLeft={1}>
                <box backgroundColor={theme.infoDim}><text content=" e " fg={theme.info} /></box>
                <text content="Check other TLDs" fg={theme.textSecondary} />
              </box>

              <text content="" />

              <box flexDirection="row" gap={1} paddingLeft={1}>
                <box backgroundColor={theme.textDisabled}><text content=" w " fg={theme.text} /></box>
                <text content="Tag for watching" fg={theme.textSecondary} />
              </box>

              <box flexDirection="row" gap={1} paddingLeft={1}>
                <box backgroundColor={theme.textDisabled}><text content=" h " fg={theme.text} /></box>
                <text content="History timeline (with deltas)" fg={theme.textSecondary} />
              </box>

              <box flexDirection="row" gap={1} paddingLeft={1}>
                <box backgroundColor={theme.textDisabled}><text content=" l " fg={theme.text} /></box>
                <text content="Load previous scan" fg={theme.textSecondary} />
              </box>

              <box flexDirection="row" gap={1} paddingLeft={1}>
                <box backgroundColor={theme.textDisabled}><text content=" c " fg={theme.text} /></box>
                <text content="Clear cache" fg={theme.textSecondary} />
              </box>

              <box flexDirection="row" gap={1} paddingLeft={1}>
                <box backgroundColor={theme.textDisabled}><text content=" x " fg={theme.text} /></box>
                <text content="Export results" fg={theme.textSecondary} />
              </box>

              <text content="" />

              <box flexDirection="row" gap={1} paddingLeft={1}>
                <box backgroundColor={theme.primaryDim}><text content=" ⏎ " fg={theme.primary} /></box>
                <text content="Rescan domain" fg={theme.textSecondary} />
              </box>

              <box flexDirection="row" gap={1} paddingLeft={1}>
                <box backgroundColor={theme.errorDim}><text content=" ⌫ " fg={theme.error} /></box>
                <text content="Remove from the list" fg={theme.textSecondary} />
              </box>

              <text content="" />
              <text content="  Press a key to act, Esc to cancel" fg={theme.textDisabled} />
            </box>
          ) : selected ? (
            <scrollbox flexGrow={1} paddingLeft={1} paddingRight={1} minHeight={0} scrollbarOptions={{ visible: true }}>
              <box flexDirection="column" gap={0} paddingRight={1}>

                {/* ══ OVERVIEW TAB ══ */}
                {intelTab === "overview" && (
                  <>
                    {/* Status + Score banner */}
                    <box flexDirection="row" gap={2} paddingLeft={1} paddingTop={1}>
                      {(() => { const ss = statusStyle(selected.status); return (<box flexDirection="row" gap={1}><text content={ss.icon} fg={ss.fg} /><text content={ss.label} fg={ss.fg} /></box>); })()}
                      {score && grade && (
                        <box flexDirection="row" gap={1}>
                          <text content={`${grade.grade}`} fg={grade.color} />
                          <text content={`${score.total}/100`} fg={theme.textMuted} />
                        </box>
                      )}
                      {selected.verification && (
                        <text content={`conf: ${selected.verification.confidence}`} fg={selected.verification.confidence === "high" ? theme.primary : theme.warning} />
                      )}
                      {selected.tagged && <text content="TAGGED" fg={theme.info} />}
                      {selected.domainAge && (
                        <text content={`age: ${selected.domainAge}`} fg={theme.textMuted} />
                      )}
                      {(() => {
                        try {
                          const dbDomain = getDomainByName(selected.domain);
                          const parts = [selected.scannedAt && formatAgo(selected.scannedAt), dbDomain && dbDomain.scan_count > 1 && `${dbDomain.scan_count}x`].filter(Boolean);
                          return parts.length > 0 ? <text content={`scanned ${parts.join(", ")}`} fg={theme.textDisabled} /> : null;
                        } catch { return null; }
                      })()}
                    </box>

                    {/* Score breakdown */}
                    {score && (
                      <box flexDirection="row" paddingLeft={2} paddingTop={1} gap={1}>
                        <text content={`len:${score.length}`} fg={theme.textDisabled} />
                        <text content={`tld:${score.tld}`} fg={theme.textDisabled} />
                        <text content={`read:${score.readability}`} fg={theme.textDisabled} />
                        <text content={`brand:${score.brandable}`} fg={theme.textDisabled} />
                        <text content={`seo:${score.seo}`} fg={theme.textDisabled} />
                      </box>
                    )}

                    {/* Contextual action hint */}
                    {selected && selected.status !== "checking" && selected.status !== "pending" && (
                      <box paddingLeft={2} paddingTop={0} flexShrink={0}>
                        <text content={
                          selected.status === "available" && registrarConfig?.apiKey
                            ? "\u2192 Press r to register  |  p to add to portfolio  |  m then l to list for sale"
                            : selected.status === "available"
                            ? "\u2192 Press p to add to portfolio  |  m then l to list for sale"
                            : selected.status === "expired"
                            ? "\u2192 Press z to snipe (auto drop catch)  |  w to watch for availability"
                            : selected.status === "taken"
                            ? "\u2192 Press d for alternatives  |  v for variations  |  Tab for more intel"
                            : selected.status === "registered"
                            ? "\u2192 Press p to add to portfolio  |  m then l to list for sale"
                            : selected.status === "error"
                            ? "\u2192 Press c to clear cache and rescan"
                            : ""
                        } fg={theme.textDisabled} />
                      </box>
                    )}

                    {/* One-line summary */}
                    {selected && selected.status !== "checking" && selected.status !== "pending" && (
                      <box paddingLeft={1} paddingTop={1} paddingBottom={1} flexShrink={0} flexDirection="row" gap={1} flexWrap="wrap">
                        {selected.status === "available" && <text content="AVAILABLE" fg={theme.primary} />}
                        {selected.status === "taken" && <text content="TAKEN" fg={theme.error} />}
                        {selected.status === "expired" && <text content="EXPIRED" fg={theme.warning} />}
                        {selected.httpProbe?.parked && <text content="| Parked" fg={theme.warning} />}
                        {selected.httpProbe?.reachable && !selected.httpProbe?.parked && <text content="| Live" fg={theme.primary} />}
                        {selected.ssl && !selected.ssl.error && selected.ssl.valid && <text content="| SSL OK" fg={theme.primary} />}
                        {selected.ssl && !selected.ssl.error && !selected.ssl.valid && <text content="| SSL Bad" fg={theme.error} />}
                        {selected.blacklist?.listed && <text content="| BLACKLISTED" fg={theme.error} />}
                        {selected.blacklist && !selected.blacklist.listed && selected.blacklist.cleanCount > 0 && <text content="| Clean" fg={theme.textDisabled} />}
                        {selected.waf?.detected && <text content={`| WAF: ${selected.waf.waf}`} fg={theme.textDisabled} />}
                        {selected.techStack?.cms && <text content={`| ${selected.techStack.cms}`} fg={theme.textDisabled} />}
                        {selected.domainAge && <text content={`| ${selected.domainAge} old`} fg={theme.textDisabled} />}
                      </box>
                    )}

                    {/* WHOIS */}
                    {selected.whois && !selected.whois.available && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.secondary} /><text content="WHOIS" fg={theme.secondary} /></box>
                        {selected.whois.registrar && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Registrar", 12)} fg={theme.textMuted} /><text content={selected.whois.registrar} fg={theme.text} /></box>)}
                        {selected.whois.createdDate && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Created", 12)} fg={theme.textMuted} /><text content={selected.whois.createdDate} fg={theme.text} /></box>)}
                        {selected.whois.expiryDate && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Expires", 12)} fg={theme.textMuted} /><text content={selected.whois.expiryDate} fg={selected.whois.expired ? theme.error : theme.text} /></box>)}
                        {selected.whois.expiryDate && (() => {
                          const daysLeft = daysUntilExpiry(selected.whois!.expiryDate);
                          return daysLeft !== null ? (
                            <box flexDirection="row" gap={1}>
                              <text content="┃" fg={theme.borderSubtle} />
                              <text content={pad("Expires in", 12)} fg={theme.textMuted} />
                              <text content={`${daysLeft}d`} fg={daysLeft < 30 ? theme.error : daysLeft < 90 ? theme.warning : theme.textSecondary} />
                            </box>
                          ) : null;
                        })()}
                        {selected.whois.nameServers.length > 0 && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("NS", 12)} fg={theme.textMuted} /><text content={selected.whois.nameServers.slice(0, 2).join(", ")} fg={theme.textSecondary} /></box>)}
                        <text content="" />
                      </box>
                    )}

                    {/* Verification */}
                    {selected.verification && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.primary} /><text content="VERIFICATION" fg={theme.primary} /></box>
                        {selected.verification.checks.map((c: string, i: number) => (
                          <box key={i} flexDirection="row" gap={1}>
                            <text content="┃" fg={theme.borderSubtle} />
                            <text content={c} fg={c.startsWith("✓") ? theme.primary : c.startsWith("✗") ? theme.error : theme.warning} />
                          </box>
                        ))}
                        <text content="" />
                      </box>
                    )}

                    {/* Registrar */}
                    {selected.registrarCheck && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.accent} /><text content="REGISTRAR" fg={theme.accent} /></box>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Available", 12)} fg={theme.textMuted} /><text content={selected.registrarCheck.available ? "Yes" : "No"} fg={selected.registrarCheck.available ? theme.primary : theme.error} /></box>
                        {selected.registrarCheck.price && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Price", 12)} fg={theme.textMuted} /><text content={formatPrice(selected.registrarCheck.price, selected.registrarCheck.currency)} fg={theme.warning} /></box>)}
                        <text content="" />
                      </box>
                    )}

                    {/* Marketplace */}
                    {selected.marketplace && selected.marketplace.length > 0 && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.warning} /><text content="MARKETPLACE" fg={theme.warning} /></box>
                        {selected.marketplace.map((m) => (
                          <box key={m.source} flexDirection="row" gap={1}>
                            <text content="┃" fg={theme.borderSubtle} />
                            <text content={pad(m.source, 12)} fg={theme.textMuted} />
                            <text content={m.price ? `$${m.price}` : m.listed ? "Listed" : "—"} fg={m.price ? theme.warning : theme.textDisabled} />
                          </box>
                        ))}
                        <text content="" />
                      </box>
                    )}

                    {/* Social Media */}
                    {selected.socialMedia && selected.socialMedia.length > 0 && (() => {
                      const avail = selected.socialMedia!.filter((s) => s.available && !s.error);
                      const taken = selected.socialMedia!.filter((s) => !s.available && !s.error);
                      return (
                        <box flexDirection="column" paddingLeft={1}>
                          <box flexDirection="row" gap={1}><text content="┃" fg={theme.info} /><text content={`SOCIAL MEDIA (${avail.length} avail / ${taken.length} taken)`} fg={theme.info} /></box>
                          {avail.slice(0, 5).map((s) => (
                            <box key={s.platform} flexDirection="row" gap={1}>
                              <text content="┃" fg={theme.borderSubtle} />
                              <text content="●" fg={theme.primary} />
                              <text content={s.platform} fg={theme.primary} />
                            </box>
                          ))}
                          {taken.slice(0, 4).map((s) => (
                            <box key={s.platform} flexDirection="row" gap={1}>
                              <text content="┃" fg={theme.borderSubtle} />
                              <text content="✕" fg={theme.textDisabled} />
                              <text content={s.platform} fg={theme.textDisabled} />
                            </box>
                          ))}
                          <text content="" />
                        </box>
                      );
                    })()}

                    {/* WHOIS History */}
                    {(() => {
                      const histCount = getHistoryCount(selected.domain);
                      return histCount > 1 ? <text content={`${histCount} snapshots`} fg={theme.textDisabled} /> : null;
                    })()}

                    {/* Registration */}
                    {selected.registration && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={selected.registration.success ? theme.secondary : theme.error} /><text content="REGISTRATION" fg={selected.registration.success ? theme.secondary : theme.error} /></box>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={selected.registration.message} fg={theme.text} /></box>
                      </box>
                    )}

                    {/* Score details */}
                    {score && score.breakdown.length > 0 && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.warning} /><text content="SCORE FACTORS" fg={theme.warning} /></box>
                        {score.breakdown.map((b: string, i: number) => (
                          <box key={i} flexDirection="row" gap={1}>
                            <text content="┃" fg={theme.borderSubtle} />
                            <text content={`· ${b}`} fg={theme.textSecondary} />
                          </box>
                        ))}
                      </box>
                    )}

                    {selected.error && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.error} /><text content="ERROR" fg={theme.error} /></box>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={selected.error} fg={theme.error} /></box>
                      </box>
                    )}
                  </>
                )}

                {/* ══ DNS TAB ══ */}
                {intelTab === "dns" && (
                  <>
                    {/* DNS Details */}
                    {selected.dns && (selected.dns.a.length > 0 || selected.dns.mx.length > 0 || selected.dns.txt.length > 0 || selected.dns.cname.length > 0) && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.info} /><text content="DNS RECORDS" fg={theme.info} /></box>
                        {selected.dns.a.length > 0 && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("A", 12)} fg={theme.textMuted} /><text content={selected.dns.a.join(", ")} fg={theme.text} /></box>)}
                        {selected.dns.aaaa.length > 0 && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("AAAA", 12)} fg={theme.textMuted} /><text content={selected.dns.aaaa.join(", ")} fg={theme.text} /></box>)}
                        {selected.dns.mx.length > 0 && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("MX", 12)} fg={theme.textMuted} /><text content={selected.dns.mx.slice(0, 3).join(", ")} fg={theme.text} /></box>)}
                        {selected.dns.txt.length > 0 && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("TXT", 12)} fg={theme.textMuted} /><text content={selected.dns.txt.slice(0, 2).join(", ")} fg={theme.textSecondary} /></box>)}
                        {selected.dns.cname.length > 0 && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("CNAME", 12)} fg={theme.textMuted} /><text content={selected.dns.cname.join(", ")} fg={theme.text} /></box>)}
                        <text content="" />
                      </box>
                    )}

                    {/* RDAP */}
                    {selected.rdap && !selected.rdap.error && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.info} /><text content="RDAP" fg={theme.info} /></box>
                        {selected.rdap.registrar && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Registrar", 12)} fg={theme.textMuted} /><text content={selected.rdap.registrar} fg={theme.text} /></box>)}
                        {selected.rdap.status.length > 0 && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Status", 12)} fg={theme.textMuted} /><text content={selected.rdap.status.slice(0, 3).join(", ")} fg={theme.textSecondary} /></box>)}
                        <text content="" />
                      </box>
                    )}

                    {/* Subdomains */}
                    {selected.subdomains && (() => {
                      const active = selected.subdomains!.filter((s) => s.resolved);
                      return active.length > 0 ? (
                        <box flexDirection="column" paddingLeft={1}>
                          <box flexDirection="row" gap={1}><text content="┃" fg={theme.secondary} /><text content={`SUBDOMAINS (${active.length} found)`} fg={theme.secondary} /></box>
                          {active.slice(0, 8).map((s) => (
                            <box key={s.subdomain} flexDirection="row" gap={1}>
                              <text content="┃" fg={theme.borderSubtle} />
                              <text content={pad(s.subdomain, 12)} fg={theme.textMuted} />
                              <text content={s.ip || ""} fg={theme.textSecondary} />
                            </box>
                          ))}
                          {active.length > 8 && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={`  +${active.length - 8} more`} fg={theme.textDisabled} /></box>)}
                          <text content="" />
                        </box>
                      ) : null;
                    })()}

                    {/* Cert Transparency (recon) */}
                    {selected.certTransparency && selected.certTransparency.subdomains.length > 0 && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.secondary} /><text content={`CERT TRANSPARENCY (${selected.certTransparency.subdomains.length} subdomains, ${selected.certTransparency.totalCerts} certs)`} fg={theme.secondary} /></box>
                        {selected.certTransparency.subdomains.slice(0, 8).map((s) => (
                          <box key={s} flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={s} fg={theme.textSecondary} /></box>
                        ))}
                        {selected.certTransparency.subdomains.length > 8 && <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={`  +${selected.certTransparency.subdomains.length - 8} more`} fg={theme.textDisabled} /></box>}
                        <text content="" />
                      </box>
                    )}

                    {/* Email Security (recon) */}
                    {selected.emailSecurity && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={selected.emailSecurity.grade <= "B" ? theme.primary : theme.error} /><text content={`EMAIL SECURITY (${selected.emailSecurity.grade})`} fg={selected.emailSecurity.grade <= "B" ? theme.primary : theme.error} /></box>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("SPF", 12)} fg={theme.textMuted} /><text content={selected.emailSecurity.spf.found ? "Found" : "Missing"} fg={selected.emailSecurity.spf.found ? theme.primary : theme.error} /></box>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("DKIM", 12)} fg={theme.textMuted} /><text content={selected.emailSecurity.dkim.found ? `Found (${selected.emailSecurity.dkim.selector})` : "Missing"} fg={selected.emailSecurity.dkim.found ? theme.primary : theme.error} /></box>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("DMARC", 12)} fg={theme.textMuted} /><text content={selected.emailSecurity.dmarc.found ? `p=${selected.emailSecurity.dmarc.policy || "?"}` : "Missing"} fg={selected.emailSecurity.dmarc.found ? theme.primary : theme.error} /></box>
                        {selected.emailSecurity.issues.slice(0, 3).map((issue, i) => (
                          <box key={i} flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={`! ${issue}`} fg={theme.warning} /></box>
                        ))}
                        <text content="" />
                      </box>
                    )}

                    {!selected.dns && !selected.rdap && !selected.subdomains && !selected.certTransparency && !selected.emailSecurity && (
                      <box paddingLeft={2} paddingTop={2}><text content="No DNS data available" fg={theme.textDisabled} /></box>
                    )}
                  </>
                )}

                {/* ══ SECURITY TAB ══ */}
                {intelTab === "security" && (
                  <>
                    {/* SSL Certificate */}
                    {selected.ssl && !selected.ssl.error && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.primary} /><text content="SSL CERTIFICATE" fg={theme.primary} /></box>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Valid", 12)} fg={theme.textMuted} /><text content={selected.ssl.valid ? "Yes" : "No"} fg={selected.ssl.valid ? theme.primary : theme.error} /></box>
                        {selected.ssl.issuer && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Issuer", 12)} fg={theme.textMuted} /><text content={selected.ssl.issuer} fg={theme.text} /></box>)}
                        {selected.ssl.daysUntilExpiry !== null && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Cert Expiry", 12)} fg={theme.textMuted} /><text content={`${selected.ssl.daysUntilExpiry}d`} fg={selected.ssl.daysUntilExpiry < 30 ? theme.error : theme.textSecondary} /></box>)}
                        {selected.ssl.protocol && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Protocol", 12)} fg={theme.textMuted} /><text content={selected.ssl.protocol} fg={theme.textSecondary} /></box>)}
                        {selected.ssl.sans.length > 0 && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("SANs", 12)} fg={theme.textMuted} /><text content={selected.ssl.sans.slice(0, 3).join(", ")} fg={theme.textSecondary} /></box>)}
                        <text content="" />
                      </box>
                    )}

                    {/* Blacklist */}
                    {selected.blacklist && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}>
                          <text content="┃" fg={selected.blacklist.listed ? theme.error : theme.primary} />
                          <text content={selected.blacklist.listed ? `BLACKLISTED (${selected.blacklist.listedCount})` : `REPUTATION (${selected.blacklist.cleanCount}/${selected.blacklist.lists.length} clean)`} fg={selected.blacklist.listed ? theme.error : theme.primary} />
                        </box>
                        {selected.blacklist.listed && selected.blacklist.lists.filter((l) => l.listed).map((l) => (
                          <box key={l.name} flexDirection="row" gap={1}>
                            <text content="┃" fg={theme.borderSubtle} />
                            <text content="⚠" fg={theme.error} />
                            <text content={l.name} fg={theme.error} />
                            {l.detail && <text content={l.detail} fg={theme.textDisabled} />}
                          </box>
                        ))}
                        {selected.blacklist.lists.filter((l) => l.error).map((l) => (
                          <box key={l.name} flexDirection="row" gap={1}>
                            <text content="┃" fg={theme.borderSubtle} />
                            <text content={`? ${l.name} could not be checked: ${l.error}`} fg={theme.textDisabled} />
                          </box>
                        ))}
                        <text content="" />
                      </box>
                    )}

                    {/* Tech Stack */}
                    {selected.techStack && selected.techStack.technologies.length > 0 && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.accent} /><text content={`TECH STACK (${selected.techStack.technologies.length})`} fg={theme.accent} /></box>
                        {selected.techStack.cms && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("CMS", 12)} fg={theme.textMuted} /><text content={selected.techStack.cms} fg={theme.text} /></box>)}
                        {selected.techStack.framework && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Framework", 12)} fg={theme.textMuted} /><text content={selected.techStack.framework} fg={theme.text} /></box>)}
                        {selected.techStack.cdn && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("CDN", 12)} fg={theme.textMuted} /><text content={selected.techStack.cdn} fg={theme.text} /></box>)}
                        {selected.techStack.analytics.length > 0 && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Analytics", 12)} fg={theme.textMuted} /><text content={selected.techStack.analytics.join(", ")} fg={theme.textSecondary} /></box>)}
                        {selected.techStack.technologies.filter((t) => !["CMS", "Framework", "CDN", "Analytics"].includes(t.category)).slice(0, 4).map((t) => (
                          <box key={t.name} flexDirection="row" gap={1}>
                            <text content="┃" fg={theme.borderSubtle} />
                            <text content={pad(t.category, 12)} fg={theme.textMuted} />
                            <text content={t.name} fg={theme.textSecondary} />
                          </box>
                        ))}
                        <text content="" />
                      </box>
                    )}

                    {/* Backlinks / Authority */}
                    {selected.backlinks && (selected.backlinks.pageRank !== null || selected.backlinks.commonCrawlPages !== null) && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.secondary} /><text content="AUTHORITY" fg={theme.secondary} /></box>
                        {selected.backlinks.pageRank !== null && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("PageRank", 12)} fg={theme.textMuted} /><text content={`${selected.backlinks.pageRank}`} fg={selected.backlinks.pageRank >= 5 ? theme.primary : theme.text} /></box>)}
                        {selected.backlinks.commonCrawlPages !== null && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("CC Pages", 12)} fg={theme.textMuted} /><text content={`~${selected.backlinks.commonCrawlPages}`} fg={theme.textSecondary} /></box>)}
                        <text content="" />
                      </box>
                    )}

                    {/* Security Headers (recon) */}
                    {selected.securityHeaders && !selected.securityHeaders.error && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={selected.securityHeaders.grade <= "B" ? theme.primary : theme.error} /><text content={`SECURITY HEADERS (${selected.securityHeaders.grade} — ${selected.securityHeaders.score}/100)`} fg={selected.securityHeaders.grade <= "B" ? theme.primary : theme.error} /></box>
                        {selected.securityHeaders.missing.slice(0, 4).map((h) => (
                          <box key={h} flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={`x ${h}`} fg={theme.error} /></box>
                        ))}
                        {selected.securityHeaders.headers.filter((h) => h.status === "good").slice(0, 3).map((h) => (
                          <box key={h.name} flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={`+ ${h.name}`} fg={theme.primary} /></box>
                        ))}
                        <text content="" />
                      </box>
                    )}

                    {/* WAF (recon) */}
                    {selected.waf && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.accent} /><text content={selected.waf.detected ? `WAF: ${selected.waf.waf} (${selected.waf.confidence})` : "WAF: None detected"} fg={selected.waf.detected ? theme.accent : theme.textDisabled} /></box>
                        <text content="" />
                      </box>
                    )}

                    {/* CORS (recon) */}
                    {selected.cors && selected.cors.vulnerable && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.error} /><text content="!! CORS MISCONFIGURATION" fg={theme.error} /></box>
                        {selected.cors.findings.filter((f) => f.allowed).slice(0, 3).map((f, i) => (
                          <box key={i} flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={f.detail} fg={theme.error} /></box>
                        ))}
                        <text content="" />
                      </box>
                    )}

                    {/* Zone Transfer (recon) */}
                    {selected.zoneTransfer && selected.zoneTransfer.vulnerable && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.error} /><text content="!! ZONE TRANSFER VULNERABLE" fg={theme.error} /></box>
                        {selected.zoneTransfer.vulnerableNs.map((ns) => (
                          <box key={ns} flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={ns} fg={theme.error} /></box>
                        ))}
                        <text content="" />
                      </box>
                    )}

                    {/* Takeover Detection (recon) */}
                    {selected.takeover && selected.takeover.vulnerable && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.error} /><text content="!! SUBDOMAIN TAKEOVER" fg={theme.error} /></box>
                        {selected.takeover.findings.filter((f) => f.status === "vulnerable").map((f) => (
                          <box key={f.subdomain} flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={`${f.subdomain} -> ${f.service}`} fg={theme.error} /></box>
                        ))}
                        <text content="" />
                      </box>
                    )}

                    {/* Path Scanner (recon) */}
                    {selected.pathScan && selected.pathScan.findings.length > 0 && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.error} /><text content={`EXPOSED PATHS (${selected.pathScan.findings.length})`} fg={theme.error} /></box>
                        {selected.pathScan.findings.slice(0, 8).map((f) => (
                          <box key={f.path} flexDirection="row" gap={1}>
                            <text content="┃" fg={theme.borderSubtle} />
                            <text content={f.severity === "critical" ? "!!" : f.severity === "high" ? "! " : ". "} fg={f.severity === "critical" ? theme.error : f.severity === "high" ? theme.warning : theme.textMuted} />
                            <text content={f.path} fg={f.severity === "critical" ? theme.error : theme.text} />
                            <text content={`${f.status}`} fg={theme.textDisabled} />
                          </box>
                        ))}
                        <text content="" />
                      </box>
                    )}

                    {!selected.ssl && !selected.blacklist && !selected.techStack && !selected.backlinks && !selected.securityHeaders && !selected.waf && !selected.cors && !selected.zoneTransfer && !selected.takeover && !selected.pathScan && (
                      <box paddingLeft={2} paddingTop={2}><text content="No security data available" fg={theme.textDisabled} /></box>
                    )}
                  </>
                )}

                {/* ══ RECON TAB ══ */}
                {intelTab === "recon" && (
                  <>
                    {/* Port Scan */}
                    {selected.portScan && selected.portScan.openPorts.length > 0 && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.error} /><text content={`OPEN PORTS (${selected.portScan.openPorts.length})`} fg={theme.error} /></box>
                        {selected.portScan.openPorts.slice(0, 10).map((p) => (
                          <box key={p.port} flexDirection="row" gap={1}>
                            <text content="┃" fg={theme.borderSubtle} />
                            <text content={pad(String(p.port), 6)} fg={theme.warning} />
                            <text content={pad(p.service, 12)} fg={theme.text} />
                            {p.banner && <text content={p.banner.slice(0, 40)} fg={theme.textDisabled} />}
                          </box>
                        ))}
                        {selected.portScan.ip && <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={`IP: ${selected.portScan.ip} (${selected.portScan.scanTime}ms)`} fg={theme.textDisabled} /></box>}
                        <text content="" />
                      </box>
                    )}

                    {/* ASN / Network */}
                    {selected.asn && !selected.asn.error && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.info} /><text content="NETWORK" fg={theme.info} /></box>
                        {selected.asn.asn && <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("ASN", 12)} fg={theme.textMuted} /><text content={`${selected.asn.asn}${selected.asn.asnName ? ` (${selected.asn.asnName})` : ""}`} fg={theme.text} /></box>}
                        {selected.asn.org && <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Org", 12)} fg={theme.textMuted} /><text content={selected.asn.org} fg={theme.text} /></box>}
                        {selected.asn.country && <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Location", 12)} fg={theme.textMuted} /><text content={`${selected.asn.city || ""}${selected.asn.city && selected.asn.country ? ", " : ""}${selected.asn.country}`} fg={theme.textSecondary} /></box>}
                        <text content="" />
                      </box>
                    )}

                    {/* Reverse IP */}
                    {selected.reverseIp && selected.reverseIp.sharedDomains.length > 0 && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.warning} /><text content={`SHARED HOSTING (${selected.reverseIp.sharedDomains.length} domains on ${selected.reverseIp.ip})`} fg={theme.warning} /></box>
                        {selected.reverseIp.sharedDomains.slice(0, 6).map((d) => (
                          <box key={d} flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={d} fg={theme.textSecondary} /></box>
                        ))}
                        {selected.reverseIp.sharedDomains.length > 6 && <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={`  +${selected.reverseIp.sharedDomains.length - 6} more`} fg={theme.textDisabled} /></box>}
                        <text content="" />
                      </box>
                    )}

                    {/* HTTP Probe */}
                    {selected.httpProbe && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.pending} /><text content="HTTP PROBE" fg={theme.pending} /></box>
                        {selected.httpProbe.reachable ? (
                          <>
                            <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Status", 12)} fg={theme.textMuted} /><text content={`${selected.httpProbe.status}`} fg={selected.httpProbe.status === 200 ? theme.primary : theme.warning} /></box>
                            {selected.httpProbe.server && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Server", 12)} fg={theme.textMuted} /><text content={selected.httpProbe.server} fg={theme.textSecondary} /></box>)}
                            {selected.httpProbe.redirectUrl && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Redirect", 12)} fg={theme.textMuted} /><text content={selected.httpProbe.redirectUrl} fg={theme.warning} /></box>)}
                            {selected.httpProbe.parked && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content="⚠ PARKED DOMAIN" fg={theme.error} /></box>)}
                          </>
                        ) : (
                          <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content="Unreachable" fg={theme.textDisabled} /></box>
                        )}
                        <text content="" />
                      </box>
                    )}

                    {/* Wayback Machine */}
                    {selected.wayback && selected.wayback.hasHistory && (
                      <box flexDirection="column" paddingLeft={1}>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.accent} /><text content="WAYBACK MACHINE" fg={theme.accent} /></box>
                        <box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Snapshots", 12)} fg={theme.textMuted} /><text content={`~${selected.wayback.snapshots} pages`} fg={theme.text} /></box>
                        {selected.wayback.firstArchived && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("First", 12)} fg={theme.textMuted} /><text content={selected.wayback.firstArchived} fg={theme.textSecondary} /></box>)}
                        {selected.wayback.lastArchived && (<box flexDirection="row" gap={1}><text content="┃" fg={theme.borderSubtle} /><text content={pad("Last", 12)} fg={theme.textMuted} /><text content={selected.wayback.lastArchived} fg={theme.textSecondary} /></box>)}
                        <text content="" />
                      </box>
                    )}

                    {!selected.portScan && !selected.asn && !selected.reverseIp && !selected.httpProbe && !selected.wayback && (
                      <box paddingLeft={2} paddingTop={2}><text content={reconMode ? "No recon data yet — rescan to collect" : "Enable recon mode (n) and rescan"} fg={theme.textDisabled} /></box>
                    )}
                  </>
                )}

                {(selected.status === "pending") && <box paddingLeft={2} paddingTop={2}><text content={mode === "scanning" ? "Queued..." : "Not scanned yet: press Enter twice, or u for the whole list"} fg={theme.textDisabled} /></box>}
                {(selected.status === "checking") && <box paddingLeft={2} paddingTop={2}><text content="Scanning..." fg={theme.warning} /></box>}
              </box>
            </scrollbox>
          ) : (
            <box flexGrow={1} alignItems="center" justifyContent="center" minHeight={0}>
              {(() => {
                const dbStats = (() => { try { return getDbStats(); } catch { return null; } })();
                const portfolio = (() => { try { return getPortfolioDashboard(); } catch { return null; } })();
                const expiring = (() => { try { return getPortfolioExpiring(30); } catch { return []; } })();
                const recentDomains = (() => { try { return getAllDomains(5, 0); } catch { return []; } })();
                const alerts = (() => { try { return getUnacknowledgedAlerts(); } catch { return []; } })();
                const hasData = dbStats && dbStats.totalScans > 0;
                const cw = Math.min(56, width - 10);
                const sep = `  ${" ".repeat(2)}${"─".repeat(cw)}`;

                return (
                  <box flexDirection="column" alignItems="center">
                    {/* Logo */}
                    <text content="" />
                    <box flexDirection="row" gap={1} justifyContent="center">
                      <text content="◆" fg={theme.primary} />
                      <text content={`DOMAIN SNIPER v${version}`} fg={theme.primary} />
                    </box>
                    <box justifyContent="center">
                      <text content="Domain Intelligence & Security Recon" fg={theme.textDisabled} />
                    </box>
                    <text content="" />

                    {/* Stats */}
                    {hasData && (
                      <>
                        <text content={sep} fg={theme.borderSubtle} />
                        <text content="" />
                        <box flexDirection="row" justifyContent="center" gap={4}>
                          <box flexDirection="column" alignItems="center">
                            <text content={`${dbStats.totalDomains}`} fg={theme.primary} />
                            <text content="domains" fg={theme.textDisabled} />
                          </box>
                          <box flexDirection="column" alignItems="center">
                            <text content={`${dbStats.totalScans}`} fg={theme.primary} />
                            <text content="scans" fg={theme.textDisabled} />
                          </box>
                          {portfolio && portfolio.totalDomains > 0 ? (
                            <box flexDirection="column" alignItems="center">
                              <text content={`$${portfolio.totalValue.toFixed(0)}`} fg={theme.warning} />
                              <text content="portfolio" fg={theme.textDisabled} />
                            </box>
                          ) : (
                            <box flexDirection="column" alignItems="center">
                              <text content={`${dbStats.totalSessions}`} fg={theme.info} />
                              <text content="sessions" fg={theme.textDisabled} />
                            </box>
                          )}
                        </box>
                        <text content="" />
                      </>
                    )}

                    {/* Alerts / Expiring */}
                    {alerts.length > 0 && (
                      <>
                        {alerts.slice(0, 2).map((a: any) => (
                          <box key={a.id} justifyContent="center">
                            <text content={`${a.severity === "critical" ? "!!" : " !"} ${a.domain}: ${a.message}`} fg={a.severity === "critical" ? theme.error : theme.warning} />
                          </box>
                        ))}
                        <text content="" />
                      </>
                    )}
                    {expiring.length > 0 && !alerts.length && (
                      <>
                        <box justifyContent="center">
                          <text content={`⚠ ${expiring.length} domain${expiring.length > 1 ? "s" : ""} expiring within 30 days`} fg={theme.warning} />
                        </box>
                        <text content="" />
                      </>
                    )}

                    {/* Recent scans */}
                    {recentDomains.length > 0 && (
                      <>
                        <text content={sep} fg={theme.borderSubtle} />
                        <text content="" />
                        <box justifyContent="center">
                          <text content="RECENT" fg={theme.textMuted} />
                        </box>
                        {recentDomains.slice(0, 3).map((d: any) => (
                          <box key={d.domain} justifyContent="center" flexDirection="row" gap={1}>
                            <text content={d.domain} fg={theme.textSecondary} />
                            {d.scan_count > 0 && <text content={`${d.scan_count}x`} fg={theme.textDisabled} />}
                          </box>
                        ))}
                        <text content="" />
                      </>
                    )}

                    {/* First run */}
                    {!hasData && (
                      <>
                        <text content={sep} fg={theme.borderSubtle} />
                        <text content="" />
                        <box justifyContent="center">
                          <text content="Press / to scan your first domain" fg={theme.textSecondary} />
                        </box>
                        <text content="" />
                      </>
                    )}

                    {/* Shortcuts */}
                    <text content={sep} fg={theme.borderSubtle} />
                    <text content="" />
                    <box flexDirection="row" justifyContent="center" gap={3}>
                      <box flexDirection="row" gap={1}><box backgroundColor={theme.primaryDim}><text content=" / " fg={theme.primary} /></box><text content="scan" fg={theme.textSecondary} /></box>
                      <box flexDirection="row" gap={1}><box backgroundColor={theme.primaryDim}><text content=" e " fg={theme.primary} /></box><text content="expand" fg={theme.textSecondary} /></box>
                      <box flexDirection="row" gap={1}><box backgroundColor={theme.primaryDim}><text content=" f " fg={theme.primary} /></box><text content="file" fg={theme.textSecondary} /></box>
                      <box flexDirection="row" gap={1}><box backgroundColor={theme.primaryDim}><text content=" ? " fg={theme.primary} /></box><text content="help" fg={theme.textSecondary} /></box>
                    </box>
                    <box flexDirection="row" justifyContent="center" gap={3}>
                      <box flexDirection="row" gap={1}><box backgroundColor={theme.warningDim}><text content=" t " fg={theme.warning} /></box><text content="snipes" fg={theme.textSecondary} /></box>
                      <box flexDirection="row" gap={1}><box backgroundColor={theme.secondaryDim}><text content=" b " fg={theme.secondary} /></box><text content="portfolio" fg={theme.textSecondary} /></box>
                      <box flexDirection="row" gap={1}><box backgroundColor={theme.accentDim}><text content=" n " fg={theme.accent} /></box><text content="recon" fg={theme.textSecondary} /></box>
                      <box flexDirection="row" gap={1}><box backgroundColor={theme.errorDim}><text content=" q " fg={theme.error} /></box><text content="quit" fg={theme.textSecondary} /></box>
                    </box>
                    <text content="" />

                    {/* Mode indicators */}
                    <box flexDirection="row" justifyContent="center" gap={2}>
                      <text content={reconMode ? "● recon" : "○ recon"} fg={reconMode ? theme.warning : theme.textDisabled} />
                      <text content={registrarConfig?.apiKey ? `● ${registrarLabel(registrarConfig)}` : "○ registrar"} fg={registrarConfig?.apiKey ? theme.secondary : theme.textDisabled} />
                    </box>
                  </box>
                );
              })()}
            </box>
          )}
        </box>
        </>
      )}
      </box>

      {/* ═══ INPUT BAR ═══ */}
      {mode === "input" && (
        <box flexShrink={0} flexDirection="row" paddingLeft={1} paddingRight={1} backgroundColor={theme.backgroundPanel} gap={1}>
          <box backgroundColor={theme.info}><text content={` ${inputLabel} `} fg={theme.background} /></box>
          <input
            key={inputLabel} // a new field for every question, or the last answer can stay in it
            focused value={inputValue}
            placeholder={inputPlaceholder}
            placeholderColor={theme.textPlaceholder} cursorColor={theme.primary}
            focusedTextColor={theme.text} focusedBackgroundColor={theme.backgroundPanel}
            width={width - inputLabel.length - 6}
            onChange={(v: string) => setInputValue(v)}
            // opentui input onSubmit type workaround
            onSubmit={((v: any) => handleSubmit(String(v))) as any}
          />
        </box>
      )}

      {/* ═══ FOOTER ═══ */}
      <box flexShrink={0} flexDirection="column">
        <text content={dLine(width)} fg={theme.border} paddingLeft={1} />
        <box flexDirection="row" justifyContent="space-between" paddingLeft={1} paddingRight={1}>
          <box flexDirection="row" gap={1}>
            {showHistory ? (
              <>
                <text content={"\u2191\u2193 navigate"} fg={theme.textMuted} />
                <box backgroundColor={theme.primaryDim}><text content={" \u23ce "} fg={theme.primary} /></box><text content="load scan" fg={theme.textMuted} />
                <box backgroundColor={theme.textDisabled}><text content=" esc " fg={theme.background} /></box><text content="close" fg={theme.textMuted} />
              </>
            ) : showActionMenu ? (
              <>
                <text content="Press a key or" fg={theme.textMuted} />
                <box backgroundColor={theme.textDisabled}><text content=" esc " fg={theme.background} /></box>
                <text content="cancel" fg={theme.textMuted} />
              </>
            ) : showPortfolio ? (
              <>
                <box backgroundColor={theme.textDisabled}><text content=" b " fg={theme.background} /></box><text content="close" fg={theme.textMuted} />
              </>
            ) : showSnipes && !showHelp && !confirmation && mode !== "input" ? (
              <>
                {([[" a ", "add"], [" ⏎ ", "price limit"], [" x ", "remove"], [" / ", "scan"], [" t ", "close"], [" q ", "quit"]] as const).map(([keys, action]) => (
                  <box key={keys} flexDirection="row" gap={1}><box backgroundColor={theme.primaryDim}><text content={keys} fg={theme.primary} /></box><text content={action} fg={theme.textMuted} /></box>
                ))}
              </>
            ) : mode === "input" ? (
              <>
                <box backgroundColor={theme.textDisabled}><text content=" ⏎ " fg={theme.background} /></box><text content="submit" fg={theme.textMuted} />
                <box backgroundColor={theme.textDisabled}><text content=" esc " fg={theme.background} /></box><text content="cancel" fg={theme.textMuted} />
              </>
            ) : mode === "idle" ? (
              <>
                <box backgroundColor={theme.primaryDim} onMouseDown={() => { setInputMode("domain"); setMode("input"); setInputValue(""); }}><text content=" / " fg={theme.primary} /></box><text content="scan" fg={theme.textMuted} />
                <box backgroundColor={theme.primaryDim} onMouseDown={() => { setInputMode("expand"); setMode("input"); setInputValue(""); }}><text content=" e " fg={theme.primary} /></box><text content="expand" fg={theme.textMuted} />
                <box backgroundColor={theme.primaryDim} onMouseDown={() => { setInputMode("file"); setMode("input"); setInputValue(""); }}><text content=" f " fg={theme.primary} /></box><text content="file" fg={theme.textMuted} />
                <box backgroundColor={theme.textDisabled} onMouseDown={() => setShowHelp(true)}><text content=" ? " fg={theme.background} /></box><text content="help" fg={theme.textMuted} />
              </>
            ) : selected ? (
              <>
                <box backgroundColor={theme.primaryDim} onMouseDown={() => setShowActionMenu(true)}><text content=" ⏎ " fg={theme.primary} /></box><text content="actions" fg={theme.textMuted} />
                <box backgroundColor={theme.textDisabled}><text content=" ␣ " fg={theme.background} /></box><text content="tag" fg={theme.textMuted} />
                <box backgroundColor={theme.textDisabled} onMouseDown={() => { setInputMode("domain"); setMode("input"); setInputValue(""); }}><text content=" / " fg={theme.background} /></box><text content="scan" fg={theme.textMuted} />
                <box backgroundColor={theme.textDisabled}><text content=" ⌫ " fg={theme.background} /></box><text content="remove" fg={theme.textMuted} />
                <box backgroundColor={theme.textDisabled}><text content=" u " fg={theme.background} /></box><text content="rescan" fg={theme.textMuted} />
                <box backgroundColor={theme.textDisabled}><text content=" Tab " fg={theme.background} /></box><text content="tabs" fg={theme.textMuted} />
                <box backgroundColor={theme.textDisabled} onMouseDown={() => setShowHelp(true)}><text content=" ? " fg={theme.background} /></box><text content="all" fg={theme.textMuted} />
              </>
            ) : (
              <>
                <box backgroundColor={theme.textDisabled}><text content=" / " fg={theme.background} /></box><text content="scan" fg={theme.textMuted} />
                <box backgroundColor={theme.textDisabled}><text content=" ? " fg={theme.background} /></box><text content="help" fg={theme.textMuted} />
              </>
            )}
          </box>
          <text content={stats.total > 0 ? `${stats.available + stats.expired}/${stats.total} actionable` : `v${version}`} fg={theme.textDisabled} />
        </box>
      </box>
    </box>
  );
}
