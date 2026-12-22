import { test, expect, describe, beforeEach, afterEach, spyOn } from "bun:test";
import { generateTotp, closeInwxSessions, INWX_PRODUCTION_URL, INWX_SANDBOX_URL } from "../src/core/inwx.js";
import {
  checkAvailabilityViaRegistrar, registerDomain, loadConfigFromEnv, registrarLabel, formatPrice,
  type RegistrarConfig,
} from "../src/core/registrar.js";
import { installFakeInwx, type FakeInwx } from "./helpers/fake-inwx.js";

const config: RegistrarConfig = { provider: "inwx", username: "tester", apiKey: "secret", sandbox: true };

let api: FakeInwx;
beforeEach(() => { api = installFakeInwx(); });
afterEach(async () => { await closeInwxSessions(); api.restore(); });

describe("generateTotp", () => {
  // RFC 6238 appendix B, SHA-1, last six digits. Secret: "12345678901234567890"
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  test("matches the RFC 6238 test vectors", () => {
    expect(generateTotp(secret, 59_000)).toBe("287082");
    expect(generateTotp(secret, 1111111109_000)).toBe("081804"); // keeps the leading zero
    expect(generateTotp(secret, 20000000000_000)).toBe("353130");
  });

  test("ignores spaces and case, rejects invalid secrets", () => {
    expect(generateTotp("gezd gnbv gy3t qojq gezd gnbv gy3t qojq", 59_000)).toBe("287082");
    expect(() => generateTotp("not-base32!", 0)).toThrow("Base32");
  });
});

describe("session handling", () => {
  test("logs in once, even for parallel requests, and sends the cookie", async () => {
    await Promise.all(["a.com", "b.com", "c.com"].map((d) => checkAvailabilityViaRegistrar(d, config)));
    expect(api.count("account.login")).toBe(1);
    expect(api.calls.filter((c) => c.method !== "account.login").every((c) => c.cookie?.startsWith("domrobot="))).toBe(true);
  });

  test("logs in again when the session expired", async () => {
    await checkAvailabilityViaRegistrar("a.com", config);
    api.expireSessions();
    const result = await checkAvailabilityViaRegistrar("a.com", config);
    expect(result.available).toBe(true);
    expect(api.count("account.login")).toBe(2);
  });

  test("does not repeat a rejected login for every domain", async () => {
    api.on["account.login"] = () => ({ code: 2200, msg: "Authentication error" });
    for (const domain of ["a.com", "b.com", "c.com"]) {
      const result = await checkAvailabilityViaRegistrar(domain, config);
      expect(result.available).toBe(false);
      expect(result.error).toContain("Authentication error");
      expect(result.error).not.toContain("secret");
    }
    expect(api.count("account.login")).toBe(1);
  });

  test("unlocks accounts with two-factor authentication", async () => {
    api.on["account.login"] = () => ({ code: 1000, resData: { tfa: "GOOGLE-AUTH" } });
    await checkAvailabilityViaRegistrar("a.com", { ...config, apiSecret: "GEZDGNBVGY3TQOJQ" });
    expect(api.calls.find((c) => c.method === "account.unlock")?.params.tan).toMatch(/^\d{6}$/);
  });

  test("waits for the next code when the current one was already used", async () => {
    // 100 ms before a new code, to keep the wait short
    const clock = spyOn(Date, "now").mockReturnValue(59_900);
    try {
      const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
      api.on["account.login"] = () => ({ code: 1000, resData: { tfa: "GOOGLE-AUTH" } });
      api.on["account.unlock"] = (c) => (c.params.tan === "287082" ? { code: 2200, msg: "Authentication error" } : { code: 1000 });
      expect((await checkAvailabilityViaRegistrar("a.com", { ...config, apiSecret: secret })).available).toBe(true);
      const codes = api.calls.filter((c) => c.method === "account.unlock").map((c) => c.params.tan);
      expect(codes).toEqual(["287082", generateTotp(secret, 60_000)]);
    } finally {
      clock.mockRestore();
    }
  });

  test("gives up after the second rejected code", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(59_900);
    try {
      api.on["account.login"] = () => ({ code: 1000, resData: { tfa: "GOOGLE-AUTH" } });
      api.on["account.unlock"] = () => ({ code: 2200, msg: "Authentication error" });
      const result = await checkAvailabilityViaRegistrar("a.com", { ...config, apiSecret: "GEZDGNBVGY3TQOJQ" });
      expect(result.error).toContain("account.unlock: Authentication error");
      expect(api.count("account.unlock")).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  test("explains a missing two-factor secret", async () => {
    api.on["account.login"] = () => ({ code: 1000, resData: { tfa: "GOOGLE-AUTH" } });
    const result = await checkAvailabilityViaRegistrar("a.com", config);
    expect(result.error).toContain("INWX_OTP_SECRET");
  });

  test("uses the sandbox unless production is requested explicitly", async () => {
    await checkAvailabilityViaRegistrar("a.com", { ...config, sandbox: undefined });
    expect(api.calls.every((c) => c.url === INWX_SANDBOX_URL)).toBe(true);
    api.calls.length = 0;
    await checkAvailabilityViaRegistrar("a.com", { ...config, sandbox: false });
    expect(api.calls.every((c) => c.url === INWX_PRODUCTION_URL)).toBe(true);
  });
});

describe("availability", () => {
  test("reports the price including VAT with its currency", async () => {
    expect(await checkAvailabilityViaRegistrar("a.com", config)).toEqual({
      domain: "a.com", available: true, provider: "inwx",
      price: 11.9, netPrice: 10, currency: "EUR", premium: false,
    });
  });

  test("reports taken domains", async () => {
    api.on["domain.check"] = () => ({ code: 1000, resData: { domain: [{ avail: 0 }] } });
    expect((await checkAvailabilityViaRegistrar("a.com", config)).available).toBe(false);
  });

  test("keeps the availability when only the price lookup fails", async () => {
    api.on["domain.getalldomainprices"] = () => ({ code: 2400, msg: "Command failed" });
    const result = await checkAvailabilityViaRegistrar("a.com", config);
    expect(result.available).toBe(true);
    expect(result.price).toBeUndefined();
    expect(result.error).toContain("Price lookup failed");
  });
});

describe("registration", () => {
  const created = () => api.calls.find((c) => c.method === "domain.create")?.params;

  test("uses the default registrant of the account and turns auto-renewal on", async () => {
    const result = await registerDomain("a.com", config);
    expect(result.success).toBe(true);
    expect(result.orderId).toBe("99");
    expect(result.message).toContain("sandbox");
    expect(created()).toMatchObject({ domain: "a.com", registrant: 4711, admin: 4712, tech: 1, billing: 1, renewalMode: "AUTORENEW" });
    expect(created()).not.toHaveProperty("agreedPrice");
  });

  test("prefers the configured registrant and renewal mode", async () => {
    await registerDomain("a.com", { ...config, registrantId: 5, renewalMode: "AUTOEXPIRE" });
    expect(created()).toMatchObject({ registrant: 5, renewalMode: "AUTOEXPIRE" });
  });

  test("sends the default nameservers of the account, which .de and others require", async () => {
    await registerDomain("a.de", config);
    expect(created()).toMatchObject({ ns: ["ns.example.net", "ns2.example.net"] });
  });

  test("sends the VAT number only when INWX asks for it", async () => {
    const orders = () => api.calls.filter((c) => c.method === "domain.create").map((c) => c.params.extData);
    const vatNumber = "DE123456789";
    await registerDomain("a.com", { ...config, vatNumber });
    expect(orders()).toEqual([undefined]);

    api.on["domain.create"] = (c) => c.params.extData ? { code: 1000, resData: { roId: 5 } }
      : { code: 2003, msg: "Required parameter missing", reason: "The following parameter is missing: VAT-NUMBER" };
    expect((await registerDomain("a.md", { ...config, vatNumber })).success).toBe(true);
    expect(orders()).toEqual([undefined, undefined, { "VAT-NUMBER": vatNumber }]);

    const missing = await registerDomain("a.md", config);
    expect(missing.success).toBe(false);
    expect(missing.error).toContain("set INWX_VAT_NUMBER");
    expect(missing.error).not.toContain("result unknown");
    expect(orders()).toHaveLength(4);
  });

  test("sends the ID number of private owners only when INWX asks for it", async () => {
    api.on["domain.create"] = (c) => (c.params.extData as any)?.["IDCARD-OR-PASSPORT-NUMBER"] ? { code: 1000, resData: { roId: 5 } }
      : { code: 2003, msg: "Required parameter missing", reason: "The following parameter is missing: IDCARD-OR-PASSPORT-NUMBER" };
    expect((await registerDomain("a.it", { ...config, idNumber: "L01X00T47", vatNumber: "DE1" })).success).toBe(true);
    expect(api.calls.at(-1)!.params.extData).toEqual({ "IDCARD-OR-PASSPORT-NUMBER": "L01X00T47" });
    expect((await registerDomain("a.it", config)).error).toContain("set INWX_ID_NUMBER");
  });

  test("confirms HTTPS-only TLDs, and gives up on fields it does not know", async () => {
    const missing = (field: string) => ({ code: 2003, msg: "Required parameter missing", reason: `The following parameter is missing: ${field}` });
    api.on["domain.create"] = (c) => (c.params.extData as any)?.["ACKNOWLEDGE-SECURE-ONLY-DEV"] === true
      ? { code: 1000, resData: { roId: 5 } } : missing("ACKNOWLEDGE-SECURE-ONLY-DEV");
    expect((await registerDomain("a.dev", config)).success).toBe(true);

    api.on["domain.create"] = () => missing("ACKNOWLEDGE-SECURE-ONLY-APP");
    const before = api.calls.filter((c) => c.method === "domain.create").length;
    expect((await registerDomain("a.app", config)).success).toBe(false); // still refused: no endless loop
    expect(api.calls.filter((c) => c.method === "domain.create").length - before).toBe(2);

    api.on["domain.create"] = () => missing("IT-CODICE-FISCALE");
    expect((await registerDomain("a.it", config)).error).toContain("IT-CODICE-FISCALE, which is not supported");
  });

  test("still tries to register when there are no default nameservers", async () => {
    api.on["nameserverset.info"] = () => ({ code: 2303, msg: "Object does not exist" });
    expect((await registerDomain("a.com", config)).success).toBe(true);
    expect(created()).not.toHaveProperty("ns");
  });

  test("uses the owner for contacts the account has no default for", async () => {
    api.on["account.info"] = () => ({ code: 1000, resData: { defaultRegistrant: 4711 } });
    await registerDomain("a.com", config);
    expect(created()).toMatchObject({ registrant: 4711, admin: 4711, tech: 4711, billing: 4711 });
  });

  test("fails without a usable registrant", async () => {
    api.on["account.info"] = () => ({ code: 1000, resData: { defaultRegistrant: 0 } });
    expect((await registerDomain("a.com", config)).error).toContain("INWX_REGISTRANT_ID");
    expect((await registerDomain("a.com", { ...config, registrantId: NaN })).error).toContain("INWX_REGISTRANT_ID");
    expect(created()).toBeUndefined();
  });

  test("says when the registration is still pending", async () => {
    api.on["domain.create"] = () => ({ code: 1001, msg: "action pending", resData: { roId: 7 } });
    const result = await registerDomain("a.com", config);
    expect(result.success).toBe(true);
    expect(result.message).toContain("waiting for the registry");
  });

  test("reports errors from INWX", async () => {
    api.on["domain.create"] = () => ({ code: 2104, msg: "Billing failure", reason: "Insufficient funds" });
    const result = await registerDomain("a.com", config);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Billing failure — Insufficient funds");
  });

  test("warns that the order may have gone through when there is no answer", async () => {
    api.on["domain.create"] = () => { throw new Error("connection lost"); };
    expect((await registerDomain("a.com", config)).error).toContain("check your INWX account");
    expect(api.count("domain.create")).toBe(1);
  });
});

describe("configuration", () => {
  test("rejects an unknown renewal mode instead of using the default", async () => {
    const typo = load({ INWX_RENEWAL_MODE: "AUTOEXPRE" })!;
    expect((await registerDomain("a.com", { ...config, renewalMode: typo.renewalMode })).error).toContain("INWX_RENEWAL_MODE");
    expect(api.count("domain.create")).toBe(0);
    expect(load({ INWX_RENEWAL_MODE: " autoexpire " })?.renewalMode).toBe("AUTOEXPIRE");
    expect(load({ INWX_RENEWAL_MODE: "" })?.renewalMode).toBeUndefined();
    expect(load({ INWX_ID_NUMBER: " L01X 00T47" })?.idNumber).toBe("L01X00T47");
    expect(load({ INWX_VAT_NUMBER: "DE 123 456 789" })?.vatNumber).toBe("DE123456789");
  });

  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (key.startsWith("INWX_") || key === "REGISTRAR_PROVIDER") delete process.env[key];
    Object.assign(process.env, saved);
  });
  const load = (env: Record<string, string>) => {
    for (const key of Object.keys(process.env)) if (key.startsWith("INWX_")) delete process.env[key];
    Object.assign(process.env, { REGISTRAR_PROVIDER: "inwx", INWX_USERNAME: "u", INWX_PASSWORD: "p" }, env);
    return loadConfigFromEnv();
  };

  test("only the exact word production leaves the sandbox", () => {
    expect(load({})?.sandbox).toBe(true);
    expect(load({ INWX_ENV: "sandbox" })?.sandbox).toBe(true);
    expect(load({ INWX_ENV: "prod" })?.sandbox).toBe(true);
    expect(load({ INWX_ENV: "Production" })?.sandbox).toBe(false);
  });

  test("needs both user name and password", () => {
    expect(load({ INWX_PASSWORD: "" })).toBeNull();
    expect(load({ INWX_USERNAME: "" })).toBeNull();
  });

  test("labels the sandbox and formats currencies", () => {
    expect(registrarLabel(load({})!)).toBe("inwx SANDBOX");
    expect(registrarLabel(load({ INWX_ENV: "production" })!)).toBe("inwx");
    expect(formatPrice(11.9, "EUR")).toBe("11.90 EUR");
    expect(formatPrice(9)).toBe("$9.00");
  });
});
