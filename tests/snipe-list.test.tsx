import { test, expect, describe, beforeAll, beforeEach, afterAll, afterEach } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../src/app.js";
import { closeInwxSessions } from "../src/core/inwx.js";
import type { RegistrarConfig } from "../src/core/registrar.js";
import { closeDb, getAllSnipes, getSnipe, markSnipeRegistered, removeSnipe, setDbPath, updateSnipeCheck, updateSnipeStatus } from "../src/core/db.js";
import { SnipeEngine, cancelSnipe, getSnipeList, snipeDomain, type SnipeTarget } from "../src/core/features/snipe.js";
import { describeLastCheck, formatAgo, isEngineOverdue } from "../src/core/features/snipe-report.js";
import { installFakeInwx, type FakeInwx } from "./helpers/fake-inwx.js";

const config: RegistrarConfig = { provider: "inwx", username: "tester", apiKey: "secret", sandbox: true };
const path = process.env.PATH;
const savedProvider = process.env.REGISTRAR_PROVIDER;
let api: FakeInwx;

/** From now on, whois describes every domain like this. */
const whoisSays = (answer: string, seconds = 0) => {
  const bin = mkdtempSync(join(tmpdir(), "domain-sniper-list-"));
  for (const [name, body] of [["whois", `sleep ${seconds}; echo '${answer}'`], ["dig", "exit 0"], ["osascript", "exit 0"]] as const) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}:${path}`;
};

beforeAll(() => { setDbPath(":memory:"); delete process.env.REGISTRAR_PROVIDER; });
afterAll(() => {
  if (savedProvider !== undefined) process.env.REGISTRAR_PROVIDER = savedProvider;
  closeDb();
});
beforeEach(() => { api = installFakeInwx(); whoisSays("Registrar: Somebody"); });
afterEach(async () => {
  for (const { domain } of getAllSnipes()) removeSnipe(domain);
  process.env.PATH = path;
  await closeInwxSessions();
  api.restore();
});

describe("changing the list", () => {
  test("a new price limit keeps the pace", () => {
    snipeDomain("a.com", { maxPrice: 10 });
    updateSnipeStatus("a.com", "dropping", "aggressive");
    updateSnipeCheck("a.com", "expired");
    const { last_checked } = getSnipe("a.com");
    snipeDomain("a.com", { maxPrice: 20 });
    expect(getSnipe("a.com")).toMatchObject({ status: "dropping", phase: "aggressive", max_price: 20, last_checked, last_status: "expired" });
  });

  test("a failed or removed domain starts again with a check right away", () => {
    for (const status of ["failed", "cancelled"] as const) {
      snipeDomain("a.com", { maxPrice: 10 });
      updateSnipeCheck("a.com", "price-blocked: too expensive");
      updateSnipeStatus("a.com", status, "aggressive");
      snipeDomain("a.com", { maxPrice: 20 });
      expect(getSnipe("a.com")).toMatchObject({ status: "watching", phase: "hourly", last_checked: null, last_status: null });
    }
  });

  test("while the engine looks a domain up: removed means not bought, and a new limit counts", async () => {
    const engine = new SnipeEngine({ registrarConfig: config });
    (engine as any).notify = async () => {};
    whoisSays("No match for domain", 0.3);

    snipeDomain("removed.com");
    let check = (engine as any).checkDomain(getSnipe("removed.com"));
    cancelSnipe("removed.com");
    await check;
    expect(getSnipe("removed.com").status).toBe("cancelled");

    snipeDomain("limited.com");
    check = (engine as any).checkDomain(getSnipe("limited.com"));
    snipeDomain("limited.com", { maxPrice: 5 }); // costs 11.90
    await check;
    expect(getSnipe("limited.com").status).toBe("failed");
    expect(api.count("domain.create")).toBe(0);
  });

  test("the most urgent come first, removed ones are gone", () => {
    for (const d of ["bought.com", "later.com", "soon.com", "dropping.com", "gone.com"]) snipeDomain(d);
    updateSnipeCheck("soon.com", "taken", "2099-01-01");
    updateSnipeStatus("dropping.com", "dropping", "aggressive");
    markSnipeRegistered("bought.com");
    cancelSnipe("gone.com");
    expect(getSnipeList().map((s) => s.domain)).toEqual(["dropping.com", "soon.com", "later.com", "bought.com"]);
  });
});

describe("texts", () => {
  const now = Date.UTC(2030, 0, 10, 12);
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString().slice(0, 19).replace("T", " ");
  const snipe = (change: Partial<SnipeTarget>): SnipeTarget => ({
    domain: "a.com", maxPrice: null, expiryDate: null, status: "watching", phase: "hourly",
    checkCount: 0, lastChecked: null, lastStatus: null, updatedAt: at(0), ...change,
  });

  test("formatAgo reads the time as UTC", () => {
    expect([null, at(0), at(5), at(150), at(3000)].map((t) => formatAgo(t, now))).toEqual(["not yet", "just now", "5m ago", "2h ago", "2d ago"]);
  });

  test("describeLastCheck", () => {
    expect(describeLastCheck(snipe({}))).toBe("Not checked yet");
    expect(describeLastCheck(snipe({ checkCount: 1, lastStatus: "taken" }))).toBe("1 check, last result: registered");
    expect(describeLastCheck(snipe({ checkCount: 2, lastStatus: "error: timeout" }))).toBe("2 checks, the last one failed: timeout");
    expect(describeLastCheck(snipe({ checkCount: 2, lastStatus: "price-blocked: 20 EUR" }))).toBe("Free, but not bought: 20 EUR");
  });

  test("isEngineOverdue", () => {
    const overdue = (...s: Partial<SnipeTarget>[]) => isEngineOverdue(s.map(snipe), now);
    expect(overdue()).toBe(false);
    expect(overdue({})).toBe(false); // just added
    expect(overdue({ updatedAt: at(10) })).toBe(true);
    expect(overdue({ lastChecked: at(60) })).toBe(false);
    expect(overdue({ lastChecked: at(100) })).toBe(true);
    expect(overdue({ updatedAt: at(10) }, { lastChecked: at(1) })).toBe(false); // busy with a long list
    expect(overdue({ status: "registered", lastChecked: at(9999) })).toBe(false);
  });
});

describe("on screen", () => {
  const open = async (domains?: string[]) => {
    const ui = await testRender(<App initialDomains={domains} />, { width: 120, height: 40 });
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; // updates arrive on their own here
    const frame = async () => { await Bun.sleep(60); await ui.renderOnce(); return ui.captureCharFrame(); };
    const until = async (text: string) => {
      for (let i = 0; i < 80; i++) { const f = await frame(); if (f.includes(text)) return f; }
      throw new Error(`"${text}" did not appear. Last frame:\n${await frame()}`);
    };
    return {
      ui, frame, until,
      press: async (key: string) => { ui.mockInput.pressKey(key); return frame(); },
      enter: async (text = "") => { if (text) await ui.mockInput.typeText(text); ui.mockInput.pressEnter(); return frame(); },
      escape: async () => { ui.mockInput.pressEscape(); await Bun.sleep(100); return frame(); },
    };
  };

  test("opens first only if there are snipes; t opens and closes it", async () => {
    let app = await open();
    expect(await app.frame()).not.toContain("SNIPE LIST");
    expect(await app.press("t")).toContain("No domains yet. Press a to add one.");
    app.ui.renderer.destroy();

    snipeDomain("first.com", { maxPrice: 50 });
    updateSnipeCheck("first.com", "taken", "2099-05-06T00:00:00Z");
    app = await open();
    try {
      expect(await app.frame()).toMatch(/▸ first\.com\s+watching\s+just now\s+2099-05-06\s+50\.00/);
      expect(await app.press("t")).not.toContain("SNIPE LIST");
      expect(await app.press("t")).toContain("first.com");
      expect(await app.press("/")).toContain(" SCAN ");
    } finally {
      app.ui.renderer.destroy();
    }
  }, 20_000);

  test("adds a domain with its price limit, but not one that is free", async () => {
    whoisSays("Registrar: Somebody\nExpiry Date: 2099-01-02");
    const { ui, press, enter, until } = await open();
    try {
      await press("t");
      expect(await press("a")).toContain("ADD TO SNIPE LIST");
      expect(await enter("nonsense")).toContain("not a domain");
      for (let i = 0; i < 8; i++) ui.mockInput.pressBackspace();
      const asked = await enter("New.com");
      expect(asked).toContain("MAX PRICE FOR new.com");
      expect(asked).toContain("e.g. 50"); // the field is empty again
      await enter("30");
      await until("▸ new.com");
      expect(getSnipe("new.com")).toMatchObject({ max_price: 30, expiry_date: "2099-01-02" });

      whoisSays("No match for domain");
      await press("a");
      await enter("free.com");
      await enter();
      await until("free.com is free right now");
      expect(getSnipe("free.com")).toBeNull();
    } finally {
      ui.renderer.destroy();
    }
  }, 20_000);

  test("changes the limit of the selected domain and removes it after a yes", async () => {
    for (const d of ["a.com", "b.com", "c.com"]) snipeDomain(d, { maxPrice: 10 });
    const { ui, press, enter, escape } = await open();
    try {
      await press("j");
      expect(await enter()).toMatch(/MAX PRICE FOR b\.com\s+10/);
      await enter("0");
      expect(getSnipe("b.com").max_price).toBe(100);
      expect(getSnipe("a.com").max_price).toBe(10);

      // The order changes, the selection stays on the same domain
      updateSnipeStatus("c.com", "dropping", "aggressive");
      const question = await press("x");
      expect(question).toContain("Remove b.com from the snipe list?");
      expect(question).toContain("y = remove");
      expect(await escape()).toContain("snipe list not changed");
      expect(getSnipe("b.com").status).toBe("watching");

      await press("x");
      const list = await press("y");
      expect(getSnipe("b.com").status).toBe("cancelled");
      expect(list).toContain("Removed b.com");
      expect(list).toContain("SNIPE LIST");
      expect(getSnipeList().map((s) => s.domain)).toEqual(["c.com", "a.com"]);
    } finally {
      ui.renderer.destroy();
    }
  }, 20_000);

  test("a long list scrolls with the selection", async () => {
    for (let i = 10; i < 60; i++) snipeDomain(`d${i}.com`);
    const { ui, press, frame } = await open();
    try {
      expect(await frame()).toContain("1 of 50");
      let last = "";
      for (let i = 0; i < 49; i++) { ui.mockInput.pressKey("j"); await Bun.sleep(15); }
      last = await frame();
      expect(last).toContain("▸ d59.com");
      expect(last).toContain("50 of 50");
      expect(await press("j")).toContain("▸ d59.com");
    } finally {
      ui.renderer.destroy();
    }
  }, 20_000);
});
