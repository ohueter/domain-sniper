import { test, expect, describe, afterEach } from "bun:test";
import { getPriceBlock, registerDomain } from "../src/core/registrar.js";
import { snipeDomain } from "../src/core/features/snipe.js";
import { parseMaxPrice } from "../src/core/validate.js";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe("maximum price", () => {
  test("getPriceBlock", () => {
    expect(getPriceBlock({ price: 10, currency: "EUR" }, 10)).toBeNull();
    expect(getPriceBlock({ price: 10.01, currency: "EUR" }, 10)).toContain("above the maximum of 10.00 EUR");
    expect(getPriceBlock({}, 10)).toContain("no price");
    expect(getPriceBlock({ price: 1 }, NaN)).toContain("Invalid");
    expect(getPriceBlock({ price: 10 })).toBeNull();
  });

  test("parseMaxPrice never turns bad input into no limit", () => {
    expect(parseMaxPrice("19.99")).toBe(19.99);
    for (const bad of ["", "abc", "0", "-5", "20,50", "Infinity"]) expect(() => parseMaxPrice(bad)).toThrow("Invalid maximum price");
  });

  test("registrars without prices refuse a limit instead of ignoring it", async () => {
    globalThis.fetch = (async () => new Response('<x Available="true"/>')) as unknown as typeof fetch;
    const result = await registerDomain("a.com", { provider: "namecheap", apiKey: "k", username: "u" }, { maxPrice: 50 });
    expect(result).toMatchObject({ success: false, priceBlocked: true });
  });
});

describe("snipe engine", () => {
  test("rejects a useless limit", () => {
    expect(() => snipeDomain("a.com", { maxPrice: 0 })).toThrow("positive");
    expect(() => snipeDomain("a.com", { maxPrice: NaN })).toThrow("positive");
  });
});
