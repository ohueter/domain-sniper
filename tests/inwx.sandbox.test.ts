/**
 * Live test against the INWX sandbox (OT&E). Nothing is charged there.
 * Skipped unless asked for:  INWX_SANDBOX_TEST=1 bun test tests/inwx.sandbox.test.ts
 * Needs REGISTRAR_PROVIDER=inwx with INWX_USERNAME and INWX_PASSWORD of a sandbox account in .env
 */
import { test, expect, describe, afterAll } from "bun:test";
import {
  checkAvailabilityViaRegistrar, closeRegistrarSessions, loadConfigFromEnv, registerDomain,
} from "../src/core/registrar.js";

const config = process.env.INWX_SANDBOX_TEST === "1" ? loadConfigFromEnv() : null;
if (process.env.INWX_SANDBOX_TEST === "1" && (config?.provider !== "inwx" || config.sandbox !== true)) {
  throw new Error("Set REGISTRAR_PROVIDER=inwx, INWX_USERNAME and INWX_PASSWORD, and do not set INWX_ENV=production");
}

describe.skipIf(!config)("INWX sandbox", () => {
  const domain = `domsniper-test-${Date.now()}.com`;
  afterAll(() => closeRegistrarSessions());

  test("a random domain is available and has a price", async () => {
    const result = await checkAvailabilityViaRegistrar(domain, config!);
    expect(result.error).toBeUndefined();
    expect(result.available).toBe(true);
    expect(result.price).toBeGreaterThan(0);
    expect(result.currency).toMatch(/^(EUR|CHF|USD)$/);
  }, 60_000);

  test("a price limit that is too low prevents the registration", async () => {
    expect(await registerDomain(domain, config!, { maxPrice: 0.01 })).toMatchObject({ success: false, priceBlocked: true });
  }, 60_000);

  // .de needs nameservers, .com does not
  test.each([domain, domain.replace(/\.com$/, ".de")])("registers %s", async (name) => {
    const result = await registerDomain(name, config!, { maxPrice: 1000 });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
  }, 120_000);
});
