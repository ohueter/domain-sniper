/**
 * INWX DomRobot API client (JSON-RPC)
 * Docs: https://www.inwx.de/en/help/apidoc
 *
 * INWX uses session cookies: account.login returns a cookie that has to be sent with
 * every further request. Accounts with two-factor authentication also need account.unlock.
 */

import { createHmac } from "crypto";
import type { AvailabilityCheckResult, RegistrarConfig, RegistrationResult } from "./registrar.js";

export const INWX_PRODUCTION_URL = "https://api.domrobot.com/jsonrpc/";
export const INWX_SANDBOX_URL = "https://api.ote.domrobot.com/jsonrpc/";

export const INWX_RENEWAL_MODES = ["AUTORENEW", "AUTODELETE", "AUTOEXPIRE"] as const;
export type InwxRenewalMode = (typeof INWX_RENEWAL_MODES)[number];

const REQUEST_TIMEOUT_MS = 30_000;
const CREATE_TIMEOUT_MS = 65_000; // same as the official INWX clients
const LOGIN_RETRY_DELAY_MS = 60_000;
const TOTP_STEP_MS = 30_000;
const TOTP_MARGIN_MS = 500; // the clocks may differ slightly

const CODE_OK = 1000;
const CODE_PENDING = 1001;
const CODE_AUTH_ERROR = 2200;
const CODE_PARAMETER_MISSING = 2003;
// Returned when a request arrives without a valid session. The command was not executed,
// so it is safe to log in again and repeat it. (The API answers 2002, not 2200, here.)
const NO_SESSION_CODES = new Set([2002, CODE_AUTH_ERROR, 2501]);

interface InwxResponse {
  code: number;
  msg?: string;
  reasonCode?: string;
  reason?: string;
  resData?: Record<string, unknown>;
}

interface InwxCheckItem {
  avail?: number;
}

interface InwxPriceItem {
  premium?: boolean | number;
  currency?: string;
  regPrice?: number;
  regPriceWithVat?: number;
}

export class InwxError extends Error {
  constructor(readonly method: string, readonly code: number, detail: string) {
    super(`INWX ${method}: ${detail} (code ${code})`);
    this.name = "InwxError";
  }
}

function toError(method: string, resp: InwxResponse): InwxError {
  const detail = [resp.msg, resp.reason].filter(Boolean).join(" — ") || "Unknown error";
  return new InwxError(method, resp.code, detail);
}

function isSuccess(code: number): boolean {
  return code >= 1000 && code < 2000 && code !== 1200; // 1200 = "Password doesn't match"
}

/** resData.domain is documented as a list; also accept an object with one entry per domain. */
function firstDomain<T>(resData: Record<string, unknown>): T | undefined {
  const list = resData.domain;
  if (Array.isArray(list)) return list[0] as T | undefined;
  if (list && typeof list === "object") return Object.values(list)[0] as T | undefined;
  return undefined;
}

// ─── Two-factor authentication (RFC 6238) ─────────────────

function decodeBase32(input: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of input.toUpperCase().replace(/[\s=-]/g, "")) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error("INWX_OTP_SECRET is not a valid Base32 string");
    value = ((value << 5) | index) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

export function generateTotp(sharedSecret: string, now: number = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / TOTP_STEP_MS)));
  const hash = createHmac("sha1", decodeBase32(sharedSecret)).update(counter).digest();
  const offset = hash[hash.length - 1]! & 0x0f;
  const code = (hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, "0");
}

// ─── Client ───────────────────────────────────────────────

export class InwxClient {
  private readonly url: string;
  private session: Promise<string> | null = null;

  constructor(private readonly config: RegistrarConfig) {
    // Production has to be requested explicitly
    this.url = config.sandbox === false ? INWX_PRODUCTION_URL : INWX_SANDBOX_URL;
  }

  /** Call an API method, logging in first if needed. Throws InwxError on any error code. */
  async call(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = REQUEST_TIMEOUT_MS
  ): Promise<{ code: number; resData: Record<string, unknown> }> {
    let session = this.getSession();
    let { body } = await this.send(method, params, await session, timeoutMs);

    if (NO_SESSION_CODES.has(body.code)) {
      // Drop the expired session, unless a parallel request already replaced it
      if (this.session === session) this.session = null;
      session = this.getSession();
      ({ body } = await this.send(method, params, await session, timeoutMs));
    }

    if (!isSuccess(body.code)) throw toError(method, body);
    return { code: body.code, resData: body.resData ?? {} };
  }

  async logout(): Promise<void> {
    const session = this.session;
    this.session = null;
    if (!session) return;
    try {
      await this.send("account.logout", {}, await session, 5000);
    } catch {
      // Best effort — the session expires on its own
    }
  }

  /** Parallel requests share one login. */
  private getSession(): Promise<string> {
    if (this.session) return this.session;
    const session = this.login();
    this.session = session;
    session.catch((err: unknown) => {
      const reset = () => { if (this.session === session) this.session = null; };
      if (err instanceof InwxError) {
        // Rejected by INWX: wait before trying again, so that scanning a long list with a
        // wrong password does not hammer the login and lock the account
        setTimeout(reset, LOGIN_RETRY_DELAY_MS).unref();
      } else {
        reset();
      }
    });
    return session;
  }

  private async login(): Promise<string> {
    const { body, cookie } = await this.send("account.login", {
      user: this.config.username ?? "",
      pass: this.config.apiKey,
    }, null, REQUEST_TIMEOUT_MS);

    if (body.code !== CODE_OK) throw toError("account.login", body);
    if (!cookie) throw new Error("INWX account.login: no session cookie received");

    const tfa = body.resData?.tfa;
    if (tfa && tfa !== "0") {
      if (!this.config.apiSecret) {
        throw new InwxError("account.login", body.code,
          "This account uses two-factor authentication — set INWX_OTP_SECRET");
      }
      await this.unlock(this.config.apiSecret, cookie);
    }
    return cookie;
  }

  /**
   * INWX accepts every code only once. If the current one was already used, for example by
   * another run a few seconds ago, wait for the next code and try that one, once.
   */
  private async unlock(secret: string, cookie: string): Promise<void> {
    const now = Date.now();
    const nextStep = (Math.floor(now / TOTP_STEP_MS) + 1) * TOTP_STEP_MS;
    const send = (time: number) =>
      this.send("account.unlock", { tan: generateTotp(secret, time) }, cookie, REQUEST_TIMEOUT_MS);

    let { body } = await send(now);
    if (body.code === CODE_AUTH_ERROR) {
      await Bun.sleep(Math.max(0, nextStep - Date.now()) + TOTP_MARGIN_MS);
      ({ body } = await send(nextStep));
    }
    if (body.code !== CODE_OK) throw toError("account.unlock", body);
  }

  private async send(
    method: string,
    params: Record<string, unknown>,
    cookie: string | null,
    timeoutMs: number
  ): Promise<{ body: InwxResponse; cookie: string }> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (cookie) headers["Cookie"] = cookie;

    const resp = await fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ method, params: { lang: "en", ...params } }),
      redirect: "error", // never forward credentials to another host
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) throw new Error(`INWX ${method}: HTTP ${resp.status}`);

    const body = (await resp.json().catch(() => null)) as InwxResponse | null;
    if (typeof body?.code !== "number") throw new Error(`INWX ${method}: unexpected response`);

    return {
      body,
      cookie: resp.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; "),
    };
  }
}

const clients = new Map<string, InwxClient>();

function getClient(config: RegistrarConfig): InwxClient {
  const key = JSON.stringify([config.sandbox !== false, config.username, config.apiKey, config.apiSecret]);
  let client = clients.get(key);
  if (!client) {
    client = new InwxClient(config);
    clients.set(key, client);
  }
  return client;
}

/** Log out of all open INWX sessions (INWX limits how many can be open at once). */
export async function closeInwxSessions(): Promise<void> {
  const open = [...clients.values()];
  clients.clear();
  await Promise.all(open.map((client) => client.logout()));
}

// ─── Registrar operations ─────────────────────────────────

export async function inwxCheckAvailability(
  domain: string,
  config: RegistrarConfig
): Promise<AvailabilityCheckResult> {
  const provider = "inwx" as const;
  const client = getClient(config);

  let available = false;
  try {
    const { resData } = await client.call("domain.check", { domain: [domain] });
    available = Number(firstDomain<InwxCheckItem>(resData)?.avail) === 1;
  } catch (err: unknown) {
    return { domain, available: false, provider, error: err instanceof Error ? err.message : "Unknown error" };
  }

  // domain.check reports neither currency nor VAT, so ask for the full price information
  try {
    const { resData } = await client.call("domain.getalldomainprices", { domain: [domain] });
    const item = firstDomain<InwxPriceItem>(resData);
    if (typeof item?.regPrice !== "number") throw new Error("INWX returned no registration price");
    return {
      domain,
      available,
      provider,
      // The regular price including VAT is the most that can be charged; promotions are ignored
      price: item.regPriceWithVat ?? item.regPrice,
      netPrice: item.regPrice,
      currency: item.currency,
      premium: Boolean(item.premium),
    };
  } catch (err: unknown) {
    return {
      domain, available, provider,
      error: `Price lookup failed: ${err instanceof Error ? err.message : "Unknown error"}`,
    };
  }
}

interface InwxContacts {
  registrant: number;
  admin: number;
  tech: number;
  billing: number;
}

/**
 * The docs call admin, tech and billing optional, but some TLDs (.com, for example) are
 * rejected without them. Uses the account defaults, or the owner where none is set.
 */
function getContacts(account: Record<string, unknown>, config: RegistrarConfig): InwxContacts {
  const isContactId = (id: number) => Number.isInteger(id) && id > 0;
  if (config.registrantId !== undefined && !isContactId(config.registrantId)) {
    throw new Error("INWX_REGISTRANT_ID must be a numeric contact ID");
  }
  const registrant = config.registrantId ?? Number(account.defaultRegistrant);
  if (!isContactId(registrant)) {
    throw new Error("No domain owner: set INWX_REGISTRANT_ID or a default registrant in your INWX account");
  }
  const orOwner = (value: unknown) => (isContactId(Number(value)) ? Number(value) : registrant);
  return {
    registrant,
    admin: orOwner(account.defaultAdmin),
    tech: orOwner(account.defaultTech),
    billing: orOwner(account.defaultBilling),
  };
}

/**
 * The default nameservers of the account. Some TLDs (.de, for example) cannot be registered
 * without nameservers. If they cannot be looked up, INWX decides whether it needs them.
 */
async function getNameservers(client: InwxClient, account: Record<string, unknown>): Promise<string[] | undefined> {
  if (!account.defaultNsset) return undefined;
  try {
    const { resData } = await client.call("nameserverset.info", { id: account.defaultNsset });
    return Array.isArray(resData.ns) && resData.ns.length > 0 ? resData.ns.map(String) : undefined;
  } catch {
    return undefined;
  }
}

/** The value for a TLD-specific field that INWX reported as missing. */
function getExtraValue(field: string, config: RegistrarConfig): string | true {
  // .dev, .app and others: browsers open websites on these TLDs only over HTTPS
  if (field.startsWith("ACKNOWLEDGE-SECURE-ONLY-")) return true;
  const fail = (hint: string) => new InwxError("domain.create", CODE_PARAMETER_MISSING, hint);
  if (field === "VAT-NUMBER") {
    if (config.vatNumber) return config.vatNumber;
    throw fail("This TLD needs the VAT number of the owner — set INWX_VAT_NUMBER");
  }
  if (field === "IDCARD-OR-PASSPORT-NUMBER") {
    if (config.idNumber) return config.idNumber;
    throw fail("This TLD needs the ID card or passport number of the owner — set INWX_ID_NUMBER");
  }
  throw fail(`This TLD needs ${field}, which is not supported — register the domain on the INWX website`);
}

/**
 * Orders the domain. Fields that only some TLDs need are sent only if INWX asks for them, so
 * that personal data does not go to registries that do not need it. INWX has refused the order
 * when it asks, so ordering again is safe.
 */
async function createDomain(client: InwxClient, order: Record<string, unknown>, config: RegistrarConfig) {
  const extData: Record<string, string | true> = {};
  for (;;) {
    try {
      const params = Object.keys(extData).length > 0 ? { ...order, extData } : order;
      return await client.call("domain.create", params, CREATE_TIMEOUT_MS);
    } catch (err: unknown) {
      if (!(err instanceof InwxError) || err.code !== CODE_PARAMETER_MISSING) throw err;
      // Fields for extData are in capitals, with a hyphen
      const missing = (err.message.match(/\b[A-Z]+(?:-[A-Z]+)+\b/g) ?? []).filter((field) => !(field in extData));
      if (missing.length === 0) throw err;
      for (const field of missing) extData[field] = getExtraValue(field, config);
    }
  }
}

export async function inwxRegister(
  domain: string,
  config: RegistrarConfig,
  options: { agreedPrice?: number } = {}
): Promise<RegistrationResult> {
  const provider = "inwx" as const;
  const where = config.sandbox === false ? "INWX" : "INWX sandbox (test only, not a real registration)";
  let submitted = false;
  try {
    const renewalMode = config.renewalMode ?? "AUTORENEW";
    if (!INWX_RENEWAL_MODES.includes(renewalMode)) {
      throw new Error(`INWX_RENEWAL_MODE must be one of ${INWX_RENEWAL_MODES.join(", ")}`);
    }
    const client = getClient(config);
    const { resData: account } = await client.call("account.info");
    const contacts = getContacts(account, config);
    const ns = await getNameservers(client, account);

    submitted = true;
    // No period: INWX then uses the default for the TLD, which is also what the price is for
    const order = {
      domain,
      ...contacts,
      ...(ns ? { ns } : {}),
      renewalMode,
      ...(options.agreedPrice !== undefined ? { agreedPrice: options.agreedPrice } : {}),
    };
    const { code, resData } = await createDomain(client, order, config);

    return {
      success: true,
      domain,
      provider,
      message: code === CODE_PENDING
        ? `Registration of ${domain} submitted to ${where}, waiting for the registry`
        : `Domain ${domain} registered via ${where}!`,
      ...(code === CODE_PENDING ? { pending: true } : {}),
      orderId: resData.roId !== undefined ? String(resData.roId) : undefined,
    };
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : "Unknown error";
    return {
      success: false,
      domain,
      provider,
      message: "Registration failed",
      // Without an answer from INWX the order may still have gone through
      error: submitted && !(err instanceof InwxError)
        ? `${error} — result unknown, check your INWX account before retrying`
        : error,
    };
  }
}
