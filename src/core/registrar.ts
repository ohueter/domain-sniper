/**
 * Domain registrar integrations
 * Supports GoDaddy, Namecheap, Cloudflare, and INWX APIs
 */

import {
  closeInwxSessions, inwxCheckAvailability, inwxRegister,
  type InwxRenewalMode,
} from "./inwx.js";

export type RegistrarProvider = "godaddy" | "namecheap" | "cloudflare" | "inwx";

interface GodaddyAvailabilityResponse {
  available: boolean;
  price?: number;
  currency?: string;
}

interface GodaddyPurchaseResponse {
  orderId?: number;
  message?: string;
}

interface CloudflareResponse<T> {
  success: boolean;
  result?: T;
  errors?: { message: string }[];
}

export interface RegistrarConfig {
  provider: RegistrarProvider;
  apiKey: string; // For INWX: the account password
  apiSecret?: string; // For INWX: the two-factor shared secret
  accountId?: string; // For Cloudflare
  username?: string; // For Namecheap and INWX
  clientIp?: string; // For Namecheap
  sandbox?: boolean; // For INWX: the test system is used unless this is false
  registrantId?: number; // For INWX: contact ID of the domain owner
  renewalMode?: InwxRenewalMode; // For INWX
  vatNumber?: string; // For INWX: of the domain owner, sent only for TLDs that require it
  idNumber?: string; // For INWX: ID card or passport number of a private owner, likewise
}

export interface RegistrationResult {
  success: boolean;
  domain: string;
  provider: RegistrarProvider;
  message: string;
  orderId?: string;
  error?: string;
  /** Not bought because of the price. Retrying will not help. */
  priceBlocked?: boolean;
  /** The order was accepted, but the registry has not confirmed it and may still refuse. */
  pending?: boolean;
}

/**
 * Waiting times before a refused order is tried again. After the last one it is given up, because
 * registrars may block accounts that repeat failing orders or logins.
 */
export const ORDER_RETRY_DELAYS_MS = [30_000, 5 * 60_000, 3600_000];
export const ORDER_RETRIES_TEXT = "Trying again at most 3 times: after 30 seconds, 5 minutes and 1 hour.";

export interface AvailabilityCheckResult {
  domain: string;
  available: boolean;
  price?: number;
  netPrice?: number; // Without VAT, if the registrar reports both
  currency?: string;
  premium?: boolean;
  provider: RegistrarProvider;
  error?: string;
}

// ─── GoDaddy ──────────────────────────────────────────────

async function godaddyCheckAvailability(
  domain: string,
  config: RegistrarConfig
): Promise<AvailabilityCheckResult> {
  try {
    const resp = await fetch(
      `https://api.godaddy.com/v1/domains/available?domain=${encodeURIComponent(domain)}`,
      {
        headers: {
          Authorization: `sso-key ${config.apiKey}:${config.apiSecret}`,
          "Content-Type": "application/json",
        },
      }
    );
    const data = (await resp.json()) as GodaddyAvailabilityResponse;
    return {
      domain,
      available: data.available === true,
      price: data.price ? data.price / 1000000 : undefined,
      currency: data.currency || "USD",
      provider: "godaddy" as const,
    };
  } catch (err: unknown) {
    return {
      domain,
      available: false,
      provider: "godaddy" as const,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

async function godaddyRegister(
  domain: string,
  config: RegistrarConfig
): Promise<RegistrationResult> {
  try {
    const body = {
      domain,
      consent: {
        agreedAt: new Date().toISOString(),
        agreedBy: config.clientIp || "127.0.0.1",
        agreementKeys: ["DNRA"],
      },
      period: 1,
      renewAuto: false,
      nameServers: [],
      privacy: false,
    };

    const resp = await fetch("https://api.godaddy.com/v1/domains/purchase", {
      method: "POST",
      headers: {
        Authorization: `sso-key ${config.apiKey}:${config.apiSecret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    const data = (await resp.json()) as GodaddyPurchaseResponse;
    if (resp.ok) {
      return {
        success: true,
        domain,
        provider: "godaddy" as const,
        message: `Domain ${domain} registered successfully!`,
        orderId: data.orderId?.toString(),
      };
    }
    return {
      success: false,
      domain,
      provider: "godaddy" as const,
      message: "Registration failed",
      error: data.message || JSON.stringify(data),
    };
  } catch (err: unknown) {
    return {
      success: false,
      domain,
      provider: "godaddy" as const,
      message: "Registration failed",
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

// ─── Namecheap ────────────────────────────────────────────

function parseNamecheapDomain(domain: string): { sld: string; tld: string } {
  const parts = domain.split(".");
  const tld = parts.slice(1).join(".");
  const sld = parts[0] || "";
  return { sld, tld };
}

async function namecheapCheckAvailability(
  domain: string,
  config: RegistrarConfig
): Promise<AvailabilityCheckResult> {
  try {
    const url = new URL("https://api.namecheap.com/xml.response");
    url.searchParams.set("ApiUser", config.username || "");
    url.searchParams.set("ApiKey", config.apiKey);
    url.searchParams.set("UserName", config.username || "");
    url.searchParams.set("ClientIp", config.clientIp || "127.0.0.1");
    url.searchParams.set("Command", "namecheap.domains.check");
    url.searchParams.set("DomainList", domain);

    const resp = await fetch(url.toString());
    const text = await resp.text();

    const available = text.includes('Available="true"');
    return {
      domain,
      available,
      provider: "namecheap" as const,
    };
  } catch (err: unknown) {
    return {
      domain,
      available: false,
      provider: "namecheap" as const,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

async function namecheapRegister(
  domain: string,
  config: RegistrarConfig
): Promise<RegistrationResult> {
  try {
    const { sld, tld } = parseNamecheapDomain(domain);
    const url = new URL("https://api.namecheap.com/xml.response");
    url.searchParams.set("ApiUser", config.username || "");
    url.searchParams.set("ApiKey", config.apiKey);
    url.searchParams.set("UserName", config.username || "");
    url.searchParams.set("ClientIp", config.clientIp || "127.0.0.1");
    url.searchParams.set("Command", "namecheap.domains.create");
    url.searchParams.set("DomainName", domain);
    url.searchParams.set("Years", "1");
    // Registrant info would need to be configured
    url.searchParams.set("AuxBillingFirstName", "Domain");
    url.searchParams.set("AuxBillingLastName", "Sniper");

    const resp = await fetch(url.toString());
    const text = await resp.text();

    if (text.includes('Status="OK"') || text.includes("DomainCreated")) {
      return {
        success: true,
        domain,
        provider: "namecheap" as const,
        message: `Domain ${domain} registered via Namecheap!`,
      };
    }

    return {
      success: false,
      domain,
      provider: "namecheap" as const,
      message: "Registration failed",
      error: text.match(/<Error.*?>(.*?)<\/Error>/)?.[1] || "Unknown error",
    };
  } catch (err: unknown) {
    return {
      success: false,
      domain,
      provider: "namecheap" as const,
      message: "Registration failed",
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

// ─── Cloudflare ───────────────────────────────────────────

async function cloudflareCheckAvailability(
  domain: string,
  config: RegistrarConfig
): Promise<AvailabilityCheckResult> {
  try {
    if (!config.accountId) {
      return {
        domain,
        available: false,
        provider: "cloudflare",
        error: "Account ID required for Cloudflare",
      };
    }

    const resp = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/registrar/domains/${domain}`,
      {
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        },
      }
    );
    const data = (await resp.json()) as CloudflareResponse<{ available?: boolean }>;

    if (!data.success) {
      return {
        domain,
        available: false,
        provider: "cloudflare" as const,
        error: data.errors?.[0]?.message || "API request failed",
      };
    }

    if (data.result?.available) {
      return {
        domain,
        available: true,
        provider: "cloudflare" as const,
      };
    }

    return {
      domain,
      available: false,
      provider: "cloudflare" as const,
    };
  } catch (err: unknown) {
    return {
      domain,
      available: false,
      provider: "cloudflare" as const,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

async function cloudflareRegister(
  domain: string,
  config: RegistrarConfig
): Promise<RegistrationResult> {
  try {
    if (!config.accountId) {
      return {
        success: false,
        domain,
        provider: "cloudflare" as const,
        message: "Registration failed",
        error: "Account ID required for Cloudflare",
      };
    }

    const resp = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/registrar/domains/${domain}/register`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          auto_renew: false,
        }),
      }
    );
    const data = (await resp.json()) as CloudflareResponse<{ id?: string }>;

    if (data.success) {
      return {
        success: true,
        domain,
        provider: "cloudflare" as const,
        message: `Domain ${domain} registered via Cloudflare!`,
        orderId: data.result?.id,
      };
    }

    return {
      success: false,
      domain,
      provider: "cloudflare" as const,
      message: "Registration failed",
      error: data.errors?.[0]?.message || "Unknown error",
    };
  } catch (err: unknown) {
    return {
      success: false,
      domain,
      provider: "cloudflare" as const,
      message: "Registration failed",
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

// ─── Unified API ──────────────────────────────────────────

export async function checkAvailabilityViaRegistrar(
  domain: string,
  config: RegistrarConfig
): Promise<AvailabilityCheckResult> {
  switch (config.provider) {
    case "godaddy":
      return godaddyCheckAvailability(domain, config);
    case "namecheap":
      return namecheapCheckAvailability(domain, config);
    case "cloudflare":
      return cloudflareCheckAvailability(domain, config);
    case "inwx":
      return inwxCheckAvailability(domain, config);
    default:
      return {
        domain,
        available: false,
        provider: config.provider,
        error: `Unknown provider: ${config.provider}`,
      };
  }
}

/**
 * Decide whether a purchase has to be refused because of its price.
 * Returns the reason, or null if it may go ahead.
 */
export function getPriceBlock(
  check: Pick<AvailabilityCheckResult, "price" | "currency" | "premium">,
  maxPrice?: number
): string | null {
  if (maxPrice === undefined) {
    return check.premium
      ? `Premium domain${check.price !== undefined ? ` for ${formatPrice(check.price, check.currency)}` : ""} — only bought with a maximum price`
      : null;
  }
  if (!(maxPrice > 0)) return "Invalid maximum price";
  if (check.price === undefined) return "The registrar reports no price, so the maximum price cannot be checked";
  if (check.price > maxPrice) {
    return `Price ${formatPrice(check.price, check.currency)} is above the maximum of ${formatPrice(maxPrice, check.currency)}`;
  }
  return null;
}

/**
 * Register a domain. With maxPrice (in the currency of the registrar account), the price is
 * checked first and nothing is bought if it is higher or unknown.
 */
export async function registerDomain(
  domain: string,
  config: RegistrarConfig,
  options: { maxPrice?: number } = {}
): Promise<RegistrationResult> {
  let check: AvailabilityCheckResult | null = null;

  // INWX is always checked, because premium domains can cost thousands
  if (options.maxPrice !== undefined || config.provider === "inwx") {
    check = await checkAvailabilityViaRegistrar(domain, config);
    const refused = { success: false, domain, provider: config.provider, message: "Registration failed" };
    if (check.error) return { ...refused, error: check.error };
    const block = getPriceBlock(check, options.maxPrice);
    if (block) return { ...refused, error: block, priceBlocked: true };
  }

  switch (config.provider) {
    case "godaddy":
      return godaddyRegister(domain, config);
    case "namecheap":
      return namecheapRegister(domain, config);
    case "cloudflare":
      return cloudflareRegister(domain, config);
    case "inwx":
      return inwxRegister(domain, config, {
        agreedPrice: check?.premium ? check.netPrice : undefined,
      });
    default:
      return {
        success: false,
        domain,
        provider: config.provider,
        message: "Unknown provider",
        error: `Unknown provider: ${config.provider}`,
      };
  }
}

/** Close registrar sessions that stay open between requests. */
export async function closeRegistrarSessions(): Promise<void> {
  await closeInwxSessions();
}

/** Name of the registrar for display, making clear when only the test system is used. */
export function registrarLabel(config: RegistrarConfig): string {
  if (config.provider !== "inwx") return config.provider;
  return config.sandbox === false ? "inwx" : "inwx SANDBOX";
}

export function formatPrice(price: number, currency: string = "USD"): string {
  return currency === "USD" ? `$${price.toFixed(2)}` : `${price.toFixed(2)} ${currency}`;
}

function loadInwxConfig(): RegistrarConfig | null {
  const username = process.env.INWX_USERNAME || "";
  const apiKey = process.env.INWX_PASSWORD || "";
  if (!username || !apiKey) return null;

  const renewalMode = (process.env.INWX_RENEWAL_MODE || "").trim().toUpperCase();
  return {
    provider: "inwx",
    username,
    apiKey,
    apiSecret: process.env.INWX_OTP_SECRET || "",
    // Anything but an explicit "production" stays on the test system
    sandbox: (process.env.INWX_ENV || "").trim().toLowerCase() !== "production",
    // An invalid ID becomes NaN and is rejected when registering
    registrantId: process.env.INWX_REGISTRANT_ID ? Number(process.env.INWX_REGISTRANT_ID) : undefined,
    vatNumber: process.env.INWX_VAT_NUMBER?.replace(/\s/g, "") || undefined,
    idNumber: process.env.INWX_ID_NUMBER?.replace(/\s/g, "") || undefined,
    // An unknown mode is kept and rejected when registering, so a typo never turns on paid renewals
    renewalMode: renewalMode ? (renewalMode as InwxRenewalMode) : undefined,
  };
}

/**
 * Load registrar config from environment variables
 */
export function loadConfigFromEnv(): RegistrarConfig | null {
  const provider = (process.env.REGISTRAR_PROVIDER || "").toLowerCase() as RegistrarProvider;

  if (provider === "inwx") return loadInwxConfig();

  if (!provider || !["godaddy", "namecheap", "cloudflare"].includes(provider)) {
    return null;
  }

  const apiKey = process.env.REGISTRAR_API_KEY || "";
  if (!apiKey) return null;

  return {
    provider,
    apiKey,
    apiSecret: process.env.REGISTRAR_API_SECRET || "",
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID || "",
    username: process.env.NAMECHEAP_USERNAME || "",
    clientIp: process.env.CLIENT_IP || "127.0.0.1",
  };
}
