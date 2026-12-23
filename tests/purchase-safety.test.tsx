import { test, expect, describe, beforeAll, beforeEach, afterAll, afterEach } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../src/app.js";
import { closeInwxSessions } from "../src/core/inwx.js";
import { getPriceBlock, registerDomain, type RegistrarConfig } from "../src/core/registrar.js";
import { closeDb, getSnipe, loadScanList, setDbPath, updateScanList } from "../src/core/db.js";
import { SnipeEngine, cancelSnipe, snipeDomain } from "../src/core/features/snipe.js";
import { createDropCatcher } from "../src/core/features/drop-catch.js";
import { DomainWatcher } from "../src/core/features/watch.js";
import { parseMaxPrice } from "../src/core/validate.js";
import { installFakeInwx, type FakeInwx } from "./helpers/fake-inwx.js";

const config: RegistrarConfig = { provider: "inwx", username: "tester", apiKey: "secret", sandbox: true };
const savedEnv = { ...process.env };
let api: FakeInwx;

beforeAll(() => {
  setDbPath(":memory:");
  // Every domain is available: whois finds nothing, dig returns no records
  const bin = mkdtempSync(join(tmpdir(), "domain-sniper-test-"));
  for (const [name, body] of [["whois", 'echo "No match for domain"'], ["dig", "exit 0"], ["osascript", "exit 0"]] as const) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  Object.assign(process.env, {
    PATH: `${bin}:${process.env.PATH}`,
    REGISTRAR_PROVIDER: "inwx", INWX_USERNAME: "tester", INWX_PASSWORD: "secret", INWX_ENV: "sandbox",
  });
});
afterAll(() => {
  for (const key of ["REGISTRAR_PROVIDER", "INWX_USERNAME", "INWX_PASSWORD", "INWX_ENV"]) delete process.env[key];
  Object.assign(process.env, savedEnv);
  closeDb();
});
beforeEach(() => {
  api = installFakeInwx();
  updateScanList([], loadScanList().map((d) => d.domain)); // the list stays from test to test
});
afterEach(async () => { await closeInwxSessions(); api.restore(); });

describe("maximum price", () => {
  test("getPriceBlock", () => {
    expect(getPriceBlock({ price: 10, currency: "EUR" }, 10)).toBeNull();
    expect(getPriceBlock({ price: 10.01, currency: "EUR" }, 10)).toContain("above the maximum of 10.00 EUR");
    expect(getPriceBlock({}, 10)).toContain("no price");
    expect(getPriceBlock({ price: 1 }, NaN)).toContain("Invalid");
    expect(getPriceBlock({ price: 5000, premium: true })).toContain("Premium");
    expect(getPriceBlock({ price: 5000, premium: true }, 6000)).toBeNull();
    expect(getPriceBlock({ price: 10 })).toBeNull();
  });

  test("parseMaxPrice never turns bad input into no limit", () => {
    expect(parseMaxPrice("19.99")).toBe(19.99);
    for (const bad of ["", "abc", "0", "-5", "20,50", "Infinity"]) expect(() => parseMaxPrice(bad)).toThrow("Invalid maximum price");
  });

  test("registerDomain buys at or below the limit only", async () => {
    const tooExpensive = await registerDomain("a.com", config, { maxPrice: 11 });
    expect(tooExpensive).toMatchObject({ success: false, priceBlocked: true });
    expect(api.count("domain.create")).toBe(0);
    expect((await registerDomain("a.com", config, { maxPrice: 11.9 })).success).toBe(true);
  });

  test("premium domains need a limit and are bought at the net price INWX quoted", async () => {
    api.restore();
    api = installFakeInwx({ regPrice: 1000, regPriceWithVat: 1190, premium: true });
    expect((await registerDomain("a.com", config)).priceBlocked).toBe(true);
    expect(api.count("domain.create")).toBe(0);
    expect((await registerDomain("a.com", config, { maxPrice: 1200 })).success).toBe(true);
    expect(api.calls.at(-1)?.params.agreedPrice).toBe(1000);
  });

  test("a failed price lookup prevents the purchase but may be retried", async () => {
    api.on["domain.getalldomainprices"] = () => ({ code: 2400, msg: "Command failed" });
    const result = await registerDomain("a.com", config, { maxPrice: 50 });
    expect(result.success).toBe(false);
    expect(result.priceBlocked).toBeUndefined();
    expect(api.count("domain.create")).toBe(0);
  });

  test("registrars without prices refuse a limit instead of ignoring it", async () => {
    globalThis.fetch = (async () => new Response('<x Available="true"/>')) as unknown as typeof fetch;
    const result = await registerDomain("a.com", { provider: "namecheap", apiKey: "k", username: "u" }, { maxPrice: 50 });
    expect(result).toMatchObject({ success: false, priceBlocked: true });
  });
});

describe("snipe engine", () => {
  const run = async (domain: string, maxPrice?: number) => {
    snipeDomain(domain, { maxPrice });
    const failures: string[] = [];
    const engine = new SnipeEngine({ registrarConfig: config, onFailed: (_d, error) => failures.push(error) });
    await (engine as any).checkDomain(getSnipe(domain));
    return { snipe: getSnipe(domain), failures };
  };

  test("does not buy above --max-price and stops trying", async () => {
    const { snipe, failures } = await run("expensive.com", 5);
    expect(api.count("domain.create")).toBe(0);
    expect(snipe.status).toBe("failed");
    expect(failures[0]).toContain("above the maximum");
  });

  test("buys within --max-price", async () => {
    const { snipe } = await run("cheap.com", 20);
    expect(api.count("domain.create")).toBe(1);
    expect(snipe.status).toBe("registered");
  });

  test("rejects a useless limit", () => {
    expect(() => snipeDomain("a.com", { maxPrice: 0 })).toThrow("positive");
    expect(() => snipeDomain("a.com", { maxPrice: NaN })).toThrow("positive");
  });

  test("a slow round is not overtaken by the next one, which could buy twice", async () => {
    snipeDomain("slow.com");
    const engine = new SnipeEngine({ registrarConfig: config });
    let checks = 0;
    (engine as any)._running = true;
    (engine as any).checkDomain = async () => { checks++; await Bun.sleep(50); };
    await Promise.all([(engine as any).tick(), (engine as any).tick()]);
    expect(checks).toBe(1);
    await engine.stop();
    cancelSnipe("slow.com");
  });

  test("stopping waits for an order in progress, but starts no new one", async () => {
    snipeDomain("in-progress.com");
    const engine = new SnipeEngine({ registrarConfig: config });
    let release = () => {};
    const attempt = (engine as any).attemptRegistration.bind(engine);
    const started = new Promise<void>((resolve) => {
      (engine as any).attemptRegistration = async (...args: unknown[]) => {
        await new Promise<void>((r) => { release = r; resolve(); });
        await attempt(...args);
      };
    });
    const check = (engine as any).checkDomain(getSnipe("in-progress.com"));
    await started;
    const stopped = engine.stop();
    release();
    await stopped;
    expect(getSnipe("in-progress.com").status).toBe("registered");
    await check;

    snipeDomain("too-late.com");
    await (engine as any).checkDomain(getSnipe("too-late.com"));
    expect(api.count("domain.create")).toBe(1);
    expect(getSnipe("too-late.com").status).toBe("watching");
  });

  test("reports a refused order once; slows down when the domain is taken again", async () => {
    const messages: string[] = [];
    const engine = new SnipeEngine({ registrarConfig: config });
    (engine as any).notify = async (_domain: string, _status: string, message: string) => { messages.push(message); };
    const check = () => (engine as any).checkDomain(getSnipe("wanted.com"));
    api.on["domain.create"] = () => ({ code: 2104, msg: "Billing failure" });
    snipeDomain("wanted.com");
    await check();
    await check();
    expect(api.count("domain.create")).toBe(2);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Billing failure");
    expect(getSnipe("wanted.com").phase).toBe("aggressive");

    const path = process.env.PATH;
    const bin = mkdtempSync(join(tmpdir(), "domain-sniper-test-"));
    writeFileSync(join(bin, "whois"), "#!/bin/sh\necho 'Registrar: Somebody'\n");
    chmodSync(join(bin, "whois"), 0o755);
    process.env.PATH = `${bin}:${path}`;
    try {
      await check();
      await check();
      expect(getSnipe("wanted.com").phase).toBe("aggressive"); // could be a mistake
      await check();
      expect(getSnipe("wanted.com")).toMatchObject({ status: "watching", phase: "hourly", order_attempts: 0 });
      expect(messages.at(-1)).toContain("registered again");
      expect(messages.at(-1)).toContain("may have gone through"); // because it had been ordered
    } finally {
      process.env.PATH = path;
    }
  });

  test("tells an unconfirmed order from a purchase, and why nothing was ordered", async () => {
    const run = async (domain: string, registrarConfig: RegistrarConfig | null) => {
      const messages: string[] = [];
      const engine = new SnipeEngine({ registrarConfig });
      (engine as any).notify = async (_domain: string, status: string, message: string) => { messages.push(`${status}: ${message}`); };
      snipeDomain(domain);
      await (engine as any).checkDomain(getSnipe(domain));
      return messages;
    };
    api.on["domain.create"] = () => ({ code: 1001, msg: "action pending", resData: { roId: 7 } });
    expect(await run("pending.com", config)).toEqual([expect.stringContaining("ordered: pending.com has been ordered via inwx SANDBOX, but")]);
    expect(getSnipe("pending.com")).toMatchObject({ status: "registered", last_status: "ordered, but not confirmed yet" });

    delete process.env.REGISTRAR_PROVIDER; // which the engine would use instead
    delete process.env.INWX_USERNAME;
    try {
      expect(await run("nobody.com", null)).toEqual([expect.stringContaining("no registrar configured")]);
      expect(getSnipe("nobody.com")).toMatchObject({ status: "failed", last_status: "reg-failed: no registrar configured" });
    } finally {
      Object.assign(process.env, { REGISTRAR_PROVIDER: "inwx", INWX_USERNAME: "tester" });
    }
  });

  describe("a refused order", () => {
    const refuse = () => { api.on["domain.create"] = () => ({ code: 2104, msg: "Billing failure" }); };
    const newEngine = (messages: string[] = []) => {
      const engine = new SnipeEngine({ registrarConfig: config }) as any;
      engine._running = true;
      engine.notify = async (_domain: string, _status: string, message: string) => { messages.push(message); };
      return engine;
    };

    test("is retried 3 times and then given up, also across restarts", async () => {
      refuse();
      const messages: string[] = [];
      snipeDomain("refused.com");
      for (let i = 1; i <= 4; i++) {
        expect(getSnipe("refused.com").status).not.toBe("failed");
        await newEngine(messages).checkDomain(getSnipe("refused.com")); // a new engine knows only the database
        expect(api.count("domain.create")).toBe(i);
      }
      expect(getSnipe("refused.com").status).toBe("failed");
      await newEngine(messages).checkDomain(getSnipe("refused.com"));
      expect(api.count("domain.create")).toBe(4);
      expect(messages).toEqual([expect.stringContaining("Trying again at most 3 times"), expect.stringContaining("given up after 4 failed orders")]);
      expect(messages[1]).toContain("Billing failure");
    });

    test("waits 30 seconds, 5 minutes and 1 hour, without lookups in between", async () => {
      refuse();
      snipeDomain("waiting.com");
      for (const seconds of [30, 300, 3600]) {
        await newEngine().checkDomain(getSnipe("waiting.com"));
        const dueAfter = (s: number) => newEngine().isDue({
          ...getSnipe("waiting.com"), last_checked: new Date(Date.now() - s * 1000).toISOString().slice(0, 19).replace("T", " "),
        });
        expect(await dueAfter(seconds - 20)).toBe(false); // 15 seconds of tolerance
        expect(await dueAfter(seconds)).toBe(true);
      }
      cancelSnipe("waiting.com");
    });

    test("an attempt counts even if the program dies during it", async () => {
      let attempts = 0;
      api.on["domain.create"] = () => { attempts = getSnipe("crash.com").order_attempts; return { code: 2104, msg: "x" }; };
      snipeDomain("crash.com");
      await newEngine().checkDomain(getSnipe("crash.com"));
      expect(attempts).toBe(1); // already while the order is on its way
      cancelSnipe("crash.com");
    });

    test("starts from the beginning when the user confirms the snipe again", async () => {
      refuse();
      snipeDomain("again.com", { maxPrice: 50 });
      await newEngine().checkDomain(getSnipe("again.com"));
      snipeDomain("again.com", { maxPrice: 50 }); // while it waits for the next attempt
      expect(getSnipe("again.com")).toMatchObject({ status: "watching", order_attempts: 0, last_checked: null });
      delete api.on["domain.create"];
      await newEngine().checkDomain(getSnipe("again.com"));
      expect(getSnipe("again.com").status).toBe("registered");
    });

    test("drop catch has the same limit, and never sends two orders at once", async () => {
      refuse();
      const messages: string[] = [];
      let failed = "";
      const catcher = createDropCatcher({ domain: "refused.org", registrarConfig: config, pollIntervalMs: 5, onFailed: (_d, error) => { failed = error; } }) as any;
      catcher.notify = async (_status: string, message: string) => { messages.push(message); };
      void catcher.start();
      const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10); };
      await until(() => messages.length === 1);
      await Bun.sleep(100);
      expect(api.count("domain.create")).toBe(1); // waits
      for (let orders = 2; orders <= 4; orders++) {
        catcher.nextOrder = 0;
        await until(() => api.count("domain.create") === orders);
      }
      await until(() => failed !== "");
      catcher.nextOrder = 0;
      await Bun.sleep(100);
      expect(api.count("domain.create")).toBe(4);
      expect(catcher.running).toBe(false);
      expect(messages).toEqual([expect.stringContaining("at most 3 times"), expect.stringContaining("given up after 4 failed orders")]);
    });
  });

  test("checks every 30s only in the last days, and remembers the expiry date", async () => {
    const path = process.env.PATH;
    const bin = mkdtempSync(join(tmpdir(), "domain-sniper-test-"));
    const statusIs = (status: string) => {
      writeFileSync(join(bin, "whois"), `#!/bin/sh\necho 'Expiry Date: 2020-01-01'\necho 'Status: ${status}'\n`);
      chmodSync(join(bin, "whois"), 0o755);
    };
    process.env.PATH = `${bin}:${path}`;
    try {
      const engine = new SnipeEngine({ registrarConfig: config });
      (engine as any).notify = async () => {};
      const check = async () => { await (engine as any).checkDomain(getSnipe("dropping.com")); return getSnipe("dropping.com"); };
      snipeDomain("dropping.com");
      statusIs("pendingDelete / redemptionPeriod");
      expect(await check()).toMatchObject({ phase: "frequent", expiry_date: "2020-01-01" });
      statusIs("pendingDelete");
      expect((await check()).phase).toBe("aggressive");
    } finally {
      process.env.PATH = path;
    }
  });

  test("failed lookups are shown and reported once, and never count as taken", async () => {
    const path = process.env.PATH;
    const bin = mkdtempSync(join(tmpdir(), "domain-sniper-test-"));
    writeFileSync(join(bin, "whois"), "#!/bin/sh\necho 'Operation timed out' >&2\nexit 1\n");
    chmodSync(join(bin, "whois"), 0o755);
    process.env.PATH = `${bin}:${path}`;
    process.env.WEBHOOK_URL = "https://example.org/hook";
    const messages: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url !== "https://example.org/hook") throw new Error("offline");
      messages.push(JSON.parse(String(init?.body)).details.message);
      return new Response("ok");
    }) as unknown as typeof fetch;
    try {
      snipeDomain("unknown.broken");
      const shown: string[] = [];
      const engine = new SnipeEngine({ registrarConfig: config, onStatusChange: (_d, _s, _p, message) => shown.push(message) });
      for (let i = 0; i < 4; i++) await (engine as any).checkDomain(getSnipe("unknown.broken"));
      expect(shown).toHaveLength(4);
      expect(shown[0]).toContain("could not be checked: Operation timed out");
      expect(getSnipe("unknown.broken")).toMatchObject({ status: "watching", last_status: expect.stringContaining("error:") });
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("3 times in a row");

      const catcher = createDropCatcher({ domain: "unknown.broken", registrarConfig: config });
      (catcher as any)._running = true;
      for (let i = 0; i < 4; i++) await (catcher as any).poll();
      expect(catcher.running).toBe(true);
      expect(messages).toHaveLength(2);
    } finally {
      process.env.PATH = path;
      delete process.env.WEBHOOK_URL;
    }
  });

  test("drop catch stops at an unlimited premium domain", async () => {
    api.restore();
    api = installFakeInwx({ regPrice: 1000, regPriceWithVat: 1190, premium: true });
    const catcher = createDropCatcher({ domain: "premium.com", registrarConfig: config });
    (catcher as any)._running = true;
    await (catcher as any).poll();
    expect(catcher.running).toBe(false);
    expect(api.count("domain.create")).toBe(0);
  });

  test("drop catch sends its result before it reports success", async () => {
    const events: string[] = [];
    const inwx = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url !== "https://example.org/hook") return inwx(url, init);
      await Bun.sleep(20);
      events.push(JSON.parse(String(init?.body)).details.message);
      return new Response("ok");
    }) as unknown as typeof fetch;
    process.env.WEBHOOK_URL = "https://example.org/hook";
    try {
      const catcher = createDropCatcher({ domain: "caught.com", registrarConfig: config, onSuccess: () => events.push("done") });
      (catcher as any)._running = true;
      await (catcher as any).poll();
      expect(events).toEqual(["caught.com has been registered via inwx SANDBOX!", "done"]);
    } finally {
      delete process.env.WEBHOOK_URL;
    }
  });
});

describe("watch mode", () => {
  test("sends one message for all news of a cycle, and none if nothing changed", async () => {
    const messages: string[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      messages.push(JSON.parse(String(init?.body)).details.message);
      return new Response("ok");
    }) as unknown as typeof fetch;
    process.env.WEBHOOK_URL = "https://example.org/hook";
    try {
      const watcher = new DomainWatcher({ domains: ["a.invalid", "b.invalid"], intervalMs: 3600000, notify: true });
      await watcher.checkOnce();
      expect(messages).toEqual(["2 domains found:\na.invalid: available\nb.invalid: available"]);
      await watcher.checkOnce();
      expect(messages).toHaveLength(1);
    } finally {
      delete process.env.WEBHOOK_URL;
    }
  }, 20_000);
});

describe("interactive app", () => {
  const open = async (domains = ["purchase-test.invalid"], autoRegister = false) => {
    const ui = await testRender(<App initialDomains={domains} autoRegister={autoRegister} />, { width: 120, height: 40 });
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; // updates arrive on their own here
    const frame = async () => { await ui.renderOnce(); return ui.captureCharFrame(); };
    const until = async (check: (frame: string) => boolean) => {
      for (let i = 0; i < 200; i++) {
        const current = await frame();
        if (check(current)) return current;
        await Bun.sleep(50);
      }
      throw new Error(`Timed out. Last frame:\n${await frame()}`);
    };
    const press = async (key: string) => { ui.mockInput.pressKey(key); await Bun.sleep(60); return frame(); };
    const first = await frame();
    await until((f) => f.includes("Scan complete") || f.includes("DONE") || /1\s+avl/.test(f));
    return { ui, press, until, first };
  };

  describe("notifications", () => {
    let messages: string[];
    beforeEach(() => {
      messages = [];
      const inwx = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (url !== "https://example.org/hook") return inwx(url, init);
        messages.push(JSON.parse(String(init?.body)).details.message);
        return new Response("ok");
      }) as unknown as typeof fetch;
      process.env.WEBHOOK_URL = "https://example.org/hook";
    });
    afterEach(() => { delete process.env.WEBHOOK_URL; });

    test("a scan sends one for everything it found", async () => {
      const { ui, until } = await open(["scan-a.invalid", "scan-b.invalid"]);
      try {
        await until(() => messages.length > 0);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toStartWith("2 domains found:");
        expect(messages[0]).toContain("scan-a.invalid: available");
        expect(messages[0]).toContain("scan-b.invalid: available");
      } finally {
        ui.renderer.destroy();
      }
    }, 20_000);

    test("buying with r sends one, a refused order none", async () => {
      const { ui, press, until } = await open();
      try {
        await until(() => messages.length === 1); // about the scan
        api.on["domain.create"] = () => ({ code: 2400, msg: "Command failed" });
        await press("r");
        await press("y");
        await until((f) => f.includes("FAIL purchase-test.invalid"));
        await Bun.sleep(100);
        expect(messages).toHaveLength(1);

        delete api.on["domain.create"];
        await press("r");
        await press("y");
        await until(() => messages.length > 1);
        expect(messages.slice(1)).toEqual(["purchase-test.invalid has been registered via inwx SANDBOX!"]);
      } finally {
        ui.renderer.destroy();
      }
    }, 20_000);

    test("a domain bought during the scan is not called available as well", async () => {
      const { ui, until } = await open(["auto.invalid"], true);
      try {
        await until((f) => f.includes("Scan complete"));
        await Bun.sleep(100);
        expect(messages).toEqual(["auto.invalid has been registered via inwx SANDBOX!"]);
      } finally {
        ui.renderer.destroy();
      }
    }, 20_000);
  });

  describe("z asks for a price limit", () => {
    let path = process.env.PATH;
    beforeEach(() => { path = process.env.PATH; });
    /** From now on, whois describes every domain like this. */
    const whoisSays = (answer: string) => {
      const bin = mkdtempSync(join(tmpdir(), "domain-sniper-test-"));
      writeFileSync(join(bin, "whois"), `#!/bin/sh\necho '${answer}'\n`);
      chmodSync(join(bin, "whois"), 0o755);
      process.env.PATH = `${bin}:${path}`;
    };
    afterEach(() => { process.env.PATH = path; });
    const type = async (ui: Awaited<ReturnType<typeof testRender>>, text: string) => {
      await ui.mockInput.typeText(text);
      ui.mockInput.pressEnter();
      await Bun.sleep(60);
      await ui.renderOnce();
      return ui.captureCharFrame();
    };

    test("sets, shows, changes and removes the limit", async () => {
      whoisSays("Registrar: Somebody");
      const { ui, press } = await open(["limit-test.invalid"]);
      const limit = () => getSnipe("limit-test.invalid")?.max_price;
      try {
        expect(await press("z")).toContain("MAX PRICE FOR limit-test.invalid");
        expect(limit()).toBeUndefined(); // nothing is added before the answer

        const refused = await type(ui, "abc");
        expect(refused).toContain("Invalid maximum price");
        expect(refused).toContain("MAX PRICE FOR");
        expect(limit()).toBeUndefined();
        for (let i = 0; i < 3; i++) ui.mockInput.pressBackspace();

        expect(await type(ui, "50")).toContain("up to 50");
        expect(getSnipe("limit-test.invalid")).toMatchObject({ max_price: 50, status: "watching" });

        // Again: shows the current limit. Escape keeps it.
        expect(await press("z")).toMatch(/MAX PRICE FOR limit-test\.invalid\s+50/);
        ui.mockInput.pressEscape();
        await Bun.sleep(150);
        expect(limit()).toBe(50);

        await press("z");
        expect(await type(ui, "0")).toContain("500.00 EUR");
        expect(limit()).toBe(500);

        await press("z");
        for (let i = 0; i < 3; i++) ui.mockInput.pressBackspace();
        expect(await type(ui, "")).toMatch(/without a\s/);
        expect(limit()).toBeNull();
        expect(api.count("domain.create")).toBe(0);
      } finally {
        ui.renderer.destroy();
        cancelSnipe("limit-test.invalid");
      }
    }, 20_000);

    test("the limit also applies to drop catch, which needs a yes", async () => {
      whoisSays("Registrar: Somebody\nExpiry Date: 2020-01-01T00:00:00Z");
      const { ui, press, until } = await open(["expired-test.invalid"]);
      try {
        await press("z");
        const prompt = await type(ui, "5");
        expect(prompt).toContain("Also watch expired-test.invalid");
        expect(prompt).toContain("then buys for up to 5");
        expect(getSnipe("expired-test.invalid")?.max_price).toBe(5);

        whoisSays("No match for domain");
        await press("y");
        await until((f) => f.includes("Drop catch failed") && f.includes("5.00 EUR"));
        expect(api.count("domain.create")).toBe(0);
      } finally {
        ui.renderer.destroy();
        cancelSnipe("expired-test.invalid");
      }
    }, 20_000);
  });

  test("recon is off, and buying needs r followed by y", async () => {
    const { ui, press, until, first } = await open();
    try {
      expect(first).toContain("recon off");
      expect(first.split("\n")[0]).not.toContain("RECON"); // badge in the title bar

      const prompt = await press("r");
      expect(prompt).toContain("CONFIRM PURCHASE");
      expect(prompt).toContain("purchase-test.invalid — 11.90 EUR");
      expect(prompt).toContain("inwx SANDBOX");
      expect(api.count("domain.create")).toBe(0);

      // Holding r down, or pressing anything but y, cancels
      expect(await press("r")).not.toContain("CONFIRM PURCHASE");
      expect(await press("y")).not.toContain("CONFIRM PURCHASE");
      expect(api.count("domain.create")).toBe(0);

      await press("r");
      await press("y");
      await until(() => api.count("domain.create") === 1);
    } finally {
      ui.renderer.destroy();
    }
  }, 20_000);
});
