import { execFile } from "child_process";
import { promisify } from "util";
import { assertValidDomain } from "../validate.js";

const execFileAsync = promisify(execFile);
const DIG_OPTIONS = ["+time=3", "+tries=1"];

/** A nameserver of the registry, by TLD. */
const nameservers = new Map<string, string>();

async function getNameserver(tld: string): Promise<string> {
  const known = nameservers.get(tld);
  if (known) return known;
  // With the dot at the end, because dig takes "md" for a record type
  const { stdout } = await execFileAsync("dig", ["+short", ...DIG_OPTIONS, `${tld}.`, "NS"], { timeout: 5000 });
  const found = stdout.split("\n").find((line) => /^[\w.-]+\.$/.test(line));
  if (!found) throw new Error(`No nameserver found for .${tld}`);
  nameservers.set(tld, found);
  return found;
}

/**
 * Whether the registry's own DNS server knows the domain. This is much cheaper for the registry
 * than whois, and current: other DNS servers remember old answers for up to a day.
 *
 * "false" does not mean free. Domains without nameservers and deleted ones that the registry
 * still holds back are missing as well. Throws if there is no answer.
 */
export async function isInRegistryDns(domain: string): Promise<boolean> {
  assertValidDomain(domain);
  const tld = domain.split(".").pop()!.toLowerCase();
  try {
    const server = await getNameserver(tld);
    const { stdout } = await execFileAsync("dig", [`@${server}`, "+norecurse", ...DIG_OPTIONS, `${domain}.`, "NS"], { timeout: 5000 });
    const status = stdout.match(/status: (\w+)/)?.[1];
    if (status === "NOERROR") return true;
    if (status === "NXDOMAIN") return false;
    throw new Error(`DNS answer: ${status ?? "none"}`);
  } catch (err: unknown) {
    nameservers.delete(tld); // use another one next time
    throw err;
  }
}
