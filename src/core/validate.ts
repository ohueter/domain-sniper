/**
 * Input validation utilities for domain names, session IDs, and file paths
 */

import { resolve, normalize } from "path";

export const DOMAIN_RE =
  /^[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?)*\.[a-z]{2,}$/;

/**
 * Check if a string is a valid domain name (case-insensitive)
 */
export function isValidDomain(domain: string): boolean {
  if (domain.length > 253) return false;
  return DOMAIN_RE.test(domain.toLowerCase());
}

/**
 * Assert that a string is a valid domain name, throwing if not
 */
export function assertValidDomain(domain: string): void {
  if (!isValidDomain(domain)) {
    throw new Error(`Invalid domain: ${domain}`);
  }
}

/**
 * Filter and normalize a list of domains to only valid ones (lowercased)
 */
export function sanitizeDomainList(domains: string[]): string[] {
  return domains
    .map((d) => d.toLowerCase())
    .filter(isValidDomain);
}

// ── TLD typo detection ──────────────────────────────────────

// Only endings that do not exist as real TLDs may be listed here (checked against
// https://data.iana.org/TLD/tlds-alpha-by-domain.txt). Correcting a real TLD such as
// .cm or .tv would make the user check, and possibly buy, a different domain.
const TLD_CORRECTIONS: Record<string, string> = {
  "commm": "com", "comm": "com", "con": "com", "vom": "com", "cim": "com",
  "conn": "com", "coom": "com", "xom": "com",
  "nett": "net", "ner": "net", "met": "net",
  "orgg": "org", "rog": "org",
  "ioo": "io", "oi": "io",
  "deev": "dev", "dve": "dev",
  "appp": "app", "ap": "app",
};

/**
 * Detect known TLD typos and return a corrected domain, or null if there is none.
 * Unknown endings are left alone: a rare TLD is not a typo.
 */
export function detectTldTypo(domain: string): string | null {
  const parts = domain.toLowerCase().split(".");
  if (parts.length < 2) return null;
  const correction = TLD_CORRECTIONS[parts[parts.length - 1]!];
  return correction ? [...parts.slice(0, -1), correction].join(".") : null;
}

/**
 * Parse a price limit given by the user. Throws instead of falling back to "no limit".
 */
export function parseMaxPrice(input: string): number {
  const price = input.trim() === "" ? NaN : Number(input);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Invalid maximum price: "${input}" (use a positive number like 19.99)`);
  }
  return price;
}

/**
 * Check if a string is a valid session ID (alphanumeric + hyphens, max 100 chars)
 */
export function isValidSessionId(id: string): boolean {
  if (id.length === 0 || id.length > 100) return false;
  return /^[a-z0-9\-]+$/.test(id);
}

/**
 * Resolve and normalize a file path, ensuring it falls within one of the allowed root directories.
 * Throws if the resolved path is outside all allowed roots.
 */
export function safePath(input: string, allowedRoots: string[]): string {
  const resolved = normalize(resolve(input));
  const isAllowed = allowedRoots.some((root) => {
    const normalizedRoot = normalize(resolve(root));
    return resolved.startsWith(normalizedRoot + "/") || resolved === normalizedRoot;
  });
  if (!isAllowed) {
    throw new Error(`Path "${input}" is outside allowed roots`);
  }
  return resolved;
}
