import { execFile } from "child_process";
import { promisify } from "util";
import { assertValidDomain } from "../validate.js";

const execFileAsync = promisify(execFile);

export interface BlacklistResult {
  domain: string;
  listed: boolean;
  lists: BlacklistEntry[];
  /** Lists that answered and do not list the domain. Lists that could not be checked are in neither count. */
  cleanCount: number;
  listedCount: number;
}

export interface BlacklistEntry {
  name: string;
  listed: boolean;
  detail: string | null;
  /** Why the list could not be checked. Nothing is known about the domain then. */
  error?: string | null;
}

interface Blacklist {
  name: string;
  zone: string;
  /** Whether an address the list answered with means that the domain is listed. */
  isListing: (address: string) => boolean;
}

const lastNumber = (address: string) => Number(address.split(".")[3]);

// Only lists of domains. Others, such as Spamhaus ZEN or SpamCop, list IP addresses.
const DOMAIN_BLACKLISTS: Blacklist[] = [
  { name: "Spamhaus DBL", zone: "dbl.spamhaus.org", isListing: (a) => a.startsWith("127.0.1.") && lastNumber(a) < 255 },
  { name: "SURBL", zone: "multi.surbl.org", isListing: (a) => a.startsWith("127.0.0.") && lastNumber(a) > 1 },
  // A bit mask. Only 2 is the blacklist; 4 (bulk mail) and 8 (under observation) include harmless domains.
  { name: "URIBL", zone: "multi.uribl.com", isListing: (a) => a.startsWith("127.0.0.") && (lastNumber(a) & 2) !== 0 },
];

/** Answers that do not say anything about the domain: the list rejects the DNS server that asked. */
function isRefusal(address: string): boolean {
  return address === "127.0.0.1" || address === "127.0.1.255" || address.startsWith("127.255.255.");
}

/** The addresses for a name; none if it does not exist. Throws if there was no proper answer. */
async function resolve(name: string, server?: string): Promise<string[]> {
  const { stdout } = await execFileAsync(
    "dig",
    [...(server ? [`@${server}`, "+norecurse"] : []), "+time=3", "+tries=1", "+noall", "+comments", "+answer", name, "A"],
    { timeout: 5000 },
  );
  const status = stdout.match(/status: (\w+)/)?.[1];
  if (status !== "NOERROR" && status !== "NXDOMAIN") throw new Error(status ?? "no answer");
  return [...stdout.matchAll(/\sIN\s+A\s+([\d.]+)/g)].map((m) => m[1]!);
}

async function getNameserver(zone: string): Promise<string | undefined> {
  const { stdout } = await execFileAsync("dig", ["+short", "+time=3", "+tries=1", zone, "NS"], { timeout: 5000 });
  return stdout.split("\n").find((line) => /^[\w.-]+\.$/.test(line));
}

async function checkBlacklist(domain: string, { name, zone, isListing }: Blacklist): Promise<BlacklistEntry> {
  const unknown = (error: string): BlacklistEntry => ({ name, listed: false, detail: null, error });
  try {
    let addresses = await resolve(`${domain}.${zone}`);
    if (addresses.some(isRefusal)) {
      // The lists reject shared DNS servers, for example those of Google or Cloudflare, because
      // these ask too much. A few requests straight from this computer are fine.
      const nameserver = await getNameserver(zone);
      if (!nameserver) return unknown("refused the DNS server");
      addresses = await resolve(`${domain}.${zone}`, nameserver);
      if (addresses.some(isRefusal)) return unknown("refused the request");
    }
    const listings = addresses.filter(isListing);
    return { name, listed: listings.length > 0, detail: listings.join(", ") || null, error: null };
  } catch {
    return unknown("did not answer");
  }
}

export async function checkBlacklists(domain: string): Promise<BlacklistResult> {
  assertValidDomain(domain);

  const results = await Promise.all(DOMAIN_BLACKLISTS.map((bl) => checkBlacklist(domain, bl)));

  const listedCount = results.filter((r) => r.listed).length;
  return {
    domain,
    listed: listedCount > 0,
    lists: results,
    cleanCount: results.filter((r) => !r.listed && !r.error).length,
    listedCount,
  };
}

/** The result in a few words, for example "clean (2/3), could not check URIBL". */
export function describeBlacklists(result: BlacklistResult): string {
  const names = (lists: BlacklistEntry[]) => lists.map((l) => l.name).join(", ");
  const unchecked = result.lists.filter((l) => l.error);
  const parts: string[] = [];
  if (result.listed) parts.push(`BLACKLISTED: ${names(result.lists.filter((l) => l.listed))}`);
  else if (result.cleanCount > 0) parts.push(`clean (${result.cleanCount}/${result.lists.length})`);
  if (unchecked.length > 0) parts.push(`could not check ${names(unchecked)}`);
  return parts.join(", ");
}
