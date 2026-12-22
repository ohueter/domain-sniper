import { assertValidDomain } from "../validate.js";

export interface RdapResult {
  domain: string;
  status: string[];
  registrar: string | null;
  registrarUrl: string | null;
  createdDate: string | null;
  updatedDate: string | null;
  expiryDate: string | null;
  nameServers: string[];
  available: boolean;
  error: string | null;
}

interface RdapResponse {
  handle?: string;
  ldhName?: string;
  status?: string[];
  entities?: Array<{
    roles?: string[];
    vcardArray?: [string, ...Array<[string, Record<string, unknown>, string, string]>];
    publicIds?: Array<{ type: string; identifier: string }>;
  }>;
  events?: Array<{ eventAction: string; eventDate: string }>;
  nameservers?: Array<{ ldhName?: string }>;
  links?: Array<{ rel?: string; href?: string }>;
  errorCode?: number;
}

// Run by the registry, but missing in the official list
const UNLISTED_RDAP_SERVERS: Record<string, string> = {
  ch: "https://rdap.nic.ch/",
  li: "https://rdap.nic.ch/",
  sh: "https://rdap.identitydigital.services/rdap/",
};

type RdapServices = [string[], string[]][];
let rdapServices: Promise<RdapServices> | null = null;

/** The official list of RDAP servers. Loaded once, because lookups can run every 30 seconds. */
function getRdapServices(): Promise<RdapServices> {
  rdapServices ??= (async () => {
    const resp = await fetch("https://data.iana.org/rdap/dns.json", { signal: AbortSignal.timeout(5000) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return ((await resp.json()) as { services: RdapServices }).services;
  })().catch((err: unknown) => {
    rdapServices = null; // try again next time
    throw err;
  });
  return rdapServices;
}

// RDAP bootstrap: resolve TLD to the correct RDAP server
async function getRdapUrl(domain: string): Promise<string | null> {
  const tld = domain.split(".").pop()?.toLowerCase() || "";
  const unlisted = UNLISTED_RDAP_SERVERS[tld] ?? null;
  try {
    for (const [tlds, urls] of await getRdapServices()) {
      if (tlds.some((t) => t.toLowerCase() === tld)) {
        return urls[0] || null;
      }
    }
    return unlisted;
  } catch {
    return unlisted;
  }
}

export async function rdapLookup(domain: string): Promise<RdapResult> {
  assertValidDomain(domain);

  const result: RdapResult = {
    domain, status: [], registrar: null, registrarUrl: null,
    createdDate: null, updatedDate: null, expiryDate: null,
    nameServers: [], available: false, error: null,
  };

  try {
    const baseUrl = await getRdapUrl(domain);
    if (!baseUrl) {
      result.error = "No RDAP server for this TLD";
      return result;
    }

    const url = `${baseUrl.replace(/\/$/, "")}/domain/${encodeURIComponent(domain)}`;
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(10000),
      headers: { Accept: "application/rdap+json" },
    });

    if (resp.status === 404) {
      result.available = true;
      return result;
    }

    if (!resp.ok) {
      result.error = `RDAP HTTP ${resp.status}`;
      return result;
    }

    const data = await resp.json() as RdapResponse;

    // Status
    result.status = data.status || [];

    // Registrar
    if (data.entities) {
      for (const entity of data.entities) {
        if (entity.roles?.includes("registrar")) {
          if (entity.vcardArray && entity.vcardArray.length > 1) {
            const vcard = entity.vcardArray[1];
            if (Array.isArray(vcard)) {
              for (const field of vcard) {
                if (Array.isArray(field) && field[0] === "fn") {
                  result.registrar = String(field[3] || "");
                }
              }
            }
          }
        }
      }
    }

    // Events (dates)
    if (data.events) {
      for (const event of data.events) {
        switch (event.eventAction) {
          case "registration": result.createdDate = event.eventDate; break;
          case "last changed": result.updatedDate = event.eventDate; break;
          case "expiration": result.expiryDate = event.eventDate; break;
        }
      }
    }

    // Nameservers
    if (data.nameservers) {
      result.nameServers = data.nameservers
        .map((ns) => ns.ldhName || "")
        .filter(Boolean);
    }

    return result;
  } catch (err: unknown) {
    result.error = err instanceof Error ? err.message : "RDAP lookup failed";
    return result;
  }
}
