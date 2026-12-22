import { execFile } from "child_process";
import { promisify } from "util";
import { assertValidDomain, isValidDomain } from "./validate.js";
import { rdapLookup } from "./features/rdap.js";

const execFileAsync = promisify(execFile);

export interface WhoisResult {
  domain: string;
  available: boolean;
  expired: boolean;
  expiryDate: string | null;
  registrar: string | null;
  createdDate: string | null;
  updatedDate: string | null;
  status: string[];
  nameServers: string[];
  rawText: string;
  error: string | null;
}

function emptyResult(domain: string): WhoisResult {
  return {
    domain,
    available: false,
    expired: false,
    expiryDate: null,
    registrar: null,
    createdDate: null,
    updatedDate: null,
    status: [],
    nameServers: [],
    rawText: "",
    error: null,
  };
}

/**
 * The whois command of macOS and BSD first prints what IANA knows about the TLD, and then the
 * answer of the registry below a line such as "# whois.nic.io". Returns only that answer, or
 * an empty string if there is none: the TLD's own data says nothing about the domain.
 */
export function registryAnswer(raw: string): string {
  if (!raw.includes("IANA WHOIS server")) return raw.trim();
  const header = raw.match(/^# [\w-]+(\.[\w-]+)+\s*$/m);
  return header ? raw.slice(header.index! + header[0].length).trim() : "";
}

/**
 * Parse a WHOIS response to extract domain info
 */
export function parseWhoisResponse(domain: string, raw: string): WhoisResult {
  const answer = registryAnswer(raw);
  const lines = answer.split("\n").map((l) => l.trim());

  const result: WhoisResult = { ...emptyResult(domain), rawText: raw };

  // Check for "not found" / available indicators
  const notFoundPatterns = [
    "no match for",
    "not found",
    "no entries found",
    "no data found",
    "domain not found",
    "no object found",
    "nothing found",
    "status: free",
    "status: available",
    "is available for registration",
    `${domain.toLowerCase()} is free`, // .nl
  ];

  const lowerRaw = answer.toLowerCase().replace(/[ \t]+/g, " ");
  for (const pattern of notFoundPatterns) {
    if (lowerRaw.includes(pattern)) {
      result.available = true;
      return result;
    }
  }

  // Extract fields
  for (const line of lines) {
    const lower = line.toLowerCase();

    // Expiry date
    if (
      !result.expiryDate &&
      (lower.startsWith("registry expiry date:") ||
        lower.startsWith("registrar registration expiration date:") ||
        lower.startsWith("expiration date:") ||
        lower.startsWith("expires:") ||
        lower.startsWith("expiry date:") ||
        lower.startsWith("paid-till:") ||
        lower.startsWith("expire:"))
    ) {
      result.expiryDate = line.split(":").slice(1).join(":").trim();
    }

    // Registrar
    if (!result.registrar && lower.startsWith("registrar:")) {
      result.registrar = line.split(":").slice(1).join(":").trim();
    }

    // Created date — prefer "Creation Date:" (registrar-level) over "created:" (TLD-level)
    if (
      lower.startsWith("creation date:") ||
      lower.startsWith("created date:") ||
      lower.startsWith("registration date:")
    ) {
      result.createdDate = line.split(":").slice(1).join(":").trim();
    } else if (!result.createdDate && lower.startsWith("created:")) {
      result.createdDate = line.split(":").slice(1).join(":").trim();
    }

    // Updated date
    if (
      !result.updatedDate &&
      (lower.startsWith("updated date:") || lower.startsWith("last updated:"))
    ) {
      result.updatedDate = line.split(":").slice(1).join(":").trim();
    }

    // Status
    if (
      lower.startsWith("domain status:") ||
      lower.startsWith("status:")
    ) {
      const status = line.split(":").slice(1).join(":").trim();
      if (status) result.status.push(status);
    }

    // Name servers
    if (lower.startsWith("name server:") || lower.startsWith("nserver:")) {
      const ns = line.split(":").slice(1).join(":").trim();
      if (ns) result.nameServers.push(ns);
    }
  }

  result.expired = isExpired(result);
  return result;
}

function isExpired(result: Pick<WhoisResult, "expiryDate" | "status">): boolean {
  if (result.expiryDate) {
    // Comparisons with an invalid date are false
    if (new Date(result.expiryDate) < new Date()) return true;
  }

  // Check status for expiration indicators
  const expiredStatuses = [
    "redemptionperiod",
    "pendingdelete",
    "expired",
    "autorenewperiod",
  ];
  // WHOIS writes "pendingDelete", RDAP "pending delete"
  return result.status.some((s) => {
    const status = s.toLowerCase().replace(/\s/g, "");
    return expiredStatuses.some((es) => status.includes(es));
  });
}

/** Whether the parsed answer says anything about the domain. */
function isConclusive(r: WhoisResult): boolean {
  return r.available || !!r.registrar || !!r.expiryDate || !!r.createdDate || r.status.length > 0 || r.nameServers.length > 0;
}

const REFUSED = /not permitted|limit (was |is |has been )?exceeded|quota|too many (requests|queries)|try again later|access denied/i;

const WHOIS_RETRY_MS = 10 * 60_000;
/** TLDs whose whois server did not answer, and when to try it again. Failing takes up to 20 seconds. */
const whoisDownUntil = new Map<string, number>();

/**
 * Look up a domain with whois, or with its successor RDAP if whois gives no usable answer:
 * some registries have turned whois off, refuse requests, or are down.
 */
export async function whoisLookup(domain: string): Promise<WhoisResult> {
  assertValidDomain(domain);
  const tld = domain.split(".").pop()!.toLowerCase();

  const isDown = (whoisDownUntil.get(tld) ?? 0) > Date.now();
  if (isDown) {
    const rdap = await lookupWithRdap(domain);
    if (!rdap.error) return rdap;
  }

  const whois = await runWhois(domain);
  if (!whois.error && isConclusive(whois)) {
    whoisDownUntil.delete(tld);
    return whois;
  }
  if (!whois.error && REFUSED.test(registryAnswer(whois.rawText))) whois.error = "WHOIS server refused the request";
  if (whois.error) whoisDownUntil.set(tld, Date.now() + WHOIS_RETRY_MS);
  if (isDown) return whois; // RDAP was already tried

  const rdap = await lookupWithRdap(domain);
  if (!rdap.error) return rdap;
  // An answer in an unknown format, without RDAP to check it: most likely the domain is taken
  return whois.error ? { ...whois, error: `${whois.error}; RDAP: ${rdap.error}` } : whois;
}

async function lookupWithRdap(domain: string): Promise<WhoisResult> {
  const rdap = await rdapLookup(domain);
  const result: WhoisResult = {
    ...emptyResult(domain),
    available: rdap.available,
    expiryDate: rdap.expiryDate,
    registrar: rdap.registrar,
    createdDate: rdap.createdDate,
    updatedDate: rdap.updatedDate,
    status: rdap.status,
    nameServers: rdap.nameServers,
    error: rdap.error,
  };
  result.expired = isExpired(result);
  return result;
}

async function runWhois(domain: string): Promise<WhoisResult> {
  try {
    const { stdout, stderr } = await execFileAsync("whois", [domain], {
      timeout: 20000,
    });

    return parseOrFail(domain, stdout || stderr || "");
  } catch (err: unknown) {
    // whois command may return non-zero but still have useful output
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    // Error messages of the command itself ("Operation timed out") are not an answer
    if (execErr.stdout) return parseOrFail(domain, execErr.stdout);
    const reason = execErr.stderr?.trim().split("\n")[0];
    return { ...emptyResult(domain), error: reason || "WHOIS server did not answer" };
  }
}

function parseOrFail(domain: string, raw: string): WhoisResult {
  if (!registryAnswer(raw)) return { ...emptyResult(domain), rawText: raw, error: "WHOIS server did not answer" };
  return parseWhoisResponse(domain, raw);
}

/**
 * Verify domain availability using multiple methods to avoid false positives
 */
export async function verifyAvailability(
  domain: string
): Promise<{ available: boolean; confidence: "high" | "medium" | "low"; checks: string[] }> {
  assertValidDomain(domain);
  const checks: string[] = [];
  let availableCount = 0;
  let totalChecks = 0;

  // Check 1: WHOIS lookup
  const whois = await whoisLookup(domain);
  totalChecks++;
  if (whois.available) {
    availableCount++;
    checks.push("✓ WHOIS: Domain not found in registry");
  } else if (whois.expired) {
    availableCount += 0.5;
    checks.push("⚠ WHOIS: Domain expired (may be in grace period)");
  } else if (whois.error) {
    checks.push(`⚠ WHOIS: Lookup failed (${whois.error})`);
  } else {
    checks.push("✗ WHOIS: Domain is registered");
  }

  // Check 2: DNS resolution check
  try {
    const { stdout } = await execFileAsync("dig", ["+short", domain, "A"], {
      timeout: 10000,
    });
    totalChecks++;
    if (!stdout.trim()) {
      availableCount++;
      checks.push("✓ DNS: No A records found");
    } else {
      checks.push(`✗ DNS: Resolves to ${stdout.trim().split("\n")[0]}`);
    }
  } catch {
    checks.push("⚠ DNS: Check failed");
  }

  // Check 3: NS record check
  try {
    const { stdout } = await execFileAsync("dig", ["+short", domain, "NS"], {
      timeout: 10000,
    });
    totalChecks++;
    if (!stdout.trim()) {
      availableCount++;
      checks.push("✓ NS: No nameservers found");
    } else {
      checks.push(`✗ NS: Has nameservers (${stdout.trim().split("\n")[0]})`);
    }
  } catch {
    checks.push("⚠ NS: Check failed");
  }

  const ratio = totalChecks > 0 ? availableCount / totalChecks : 0;
  let confidence: "high" | "medium" | "low" = "low";
  if (ratio >= 0.8) confidence = "high";
  else if (ratio >= 0.5) confidence = "medium";

  return {
    available: ratio >= 0.5,
    confidence,
    checks,
  };
}

/**
 * Parse a domain list from file content (one domain per line)
 */
export function parseDomainList(content: string): string[] {
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith("//"))
    .map((line) => line.toLowerCase())
    .filter(isValidDomain);
}
