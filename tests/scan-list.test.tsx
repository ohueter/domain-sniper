import { test, expect, describe, beforeAll, beforeEach, afterAll, afterEach } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../src/app.js";
import { closeInwxSessions } from "../src/core/inwx.js";
import { clearCache, closeDb, getDb, loadScanList, removeSnipe, setDbPath, updateScanList } from "../src/core/db.js";
import { snipeDomain } from "../src/core/features/snipe.js";
import { createEmptyEntry, type DomainEntry } from "../src/core/types.js";
import { getScanListChanges } from "../src/scan-list.js";
import { installFakeInwx, type FakeInwx } from "./helpers/fake-inwx.js";

const NAMES = ["REGISTRAR_PROVIDER", "INWX_USERNAME", "INWX_PASSWORD", "INWX_ENV", "PATH"] as const;
const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
let api: FakeInwx;

const whoisSays = (answer: string) => {
  const bin = mkdtempSync(join(tmpdir(), "domain-sniper-scan-"));
  for (const [name, body] of [["whois", `echo '${answer}'`], ["dig", "exit 0"], ["osascript", "exit 0"]] as const) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}:${saved.PATH}`;
};
const entry = (domain: string, change: Partial<DomainEntry> = {}): DomainEntry => ({ ...createEmptyEntry(domain), status: "taken", ...change });
const list = () => Object.fromEntries(loadScanList().map((d) => [d.domain, d.status]));

beforeAll(() => {
  setDbPath(":memory:");
  Object.assign(process.env, { REGISTRAR_PROVIDER: "inwx", INWX_USERNAME: "tester", INWX_PASSWORD: "secret", INWX_ENV: "sandbox" });
});
afterAll(() => {
  for (const n of NAMES) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; }
  closeDb();
});
beforeEach(() => {
  api = installFakeInwx();
  whoisSays("Registrar: Somebody");
  clearCache();
  updateScanList([], loadScanList().map((d) => d.domain));
});
afterEach(async () => { await closeInwxSessions(); api.restore(); });

const open = async (props: Parameters<typeof App>[0] = {}) => {
  const ui = await testRender(<App {...props} />, { width: 130, height: 40 });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; // updates arrive on their own here
  const frame = async () => { await Bun.sleep(70); await ui.renderOnce(); return ui.captureCharFrame(); };
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 100; i++) { await frame(); if (await check()) return frame(); }
    throw new Error(`Timed out. Last frame:\n${await frame()}`);
  };
  return {
    ui, frame, until,
    scanned: () => until(async () => (await frame()).includes("READY")),
    press: async (key: string, modifiers?: { shift?: boolean }) => { ui.mockInput.pressKey(key, modifiers); return frame(); },
    backspace: async () => { ui.mockInput.pressBackspace(); return frame(); },
    scan: async (text: string) => { ui.mockInput.pressKey("/"); await frame(); await ui.mockInput.typeText(text); ui.mockInput.pressEnter(); await frame(); },
  };
};

test("getScanListChanges saves only what changed, and no unfinished states of known domains", () => {
  const [a, b, c] = [entry("a.com"), entry("b.com"), entry("c.com")];
  const tagged = { ...b, tagged: true };
  expect(getScanListChanges([a, b, c], [a, tagged])).toEqual({ changed: [tagged], removed: ["c.com"] });
  expect(getScanListChanges([a], [{ ...a, status: "checking" }]).changed).toEqual([]);
  expect(getScanListChanges([], [entry("new.com", { status: "pending" })]).changed).toHaveLength(1);
});

test("an unreadable result does not lose the domain", () => {
  updateScanList([entry("a.com"), entry("broken.com")], []);
  getDb().run("UPDATE scan_list SET data = '{' WHERE domain = 'broken.com'");
  expect(list()).toEqual({ "a.com": "taken", "broken.com": "pending" });
});

test("a domain whose first scan was interrupted counts as not scanned", () => {
  updateScanList([entry("a.com", { status: "checking" })], []);
  expect(list()).toEqual({ "a.com": "pending" });
});

describe("in the dashboard", () => {
  test("scanned domains are there again after closing, with result and tag", async () => {
    let app = await open();
    await app.scan("keep.invalid");
    await app.until(() => list()["keep.invalid"] === "taken");
    await app.scanned();
    await app.press(" ");
    app.ui.renderer.destroy();

    app = await open();
    try {
      const f = await app.frame();
      expect(f).toContain("READY");
      expect(f).toContain("TARGETS (1)");
      expect(f).toContain("TAGGED");
      expect(f).toContain("scanned just now");

      // Added to the list, not replacing it, and selected although it is not the first one
      await app.scan("later.invalid");
      await app.until(() => list()["later.invalid"] === "taken");
      const both = await app.scanned();
      expect(both).toContain("TARGETS (2)");
      expect(both).not.toContain("TAGGED"); // the details are those of later.invalid
    } finally {
      app.ui.renderer.destroy();
    }
  }, 20_000);

  test("domains given on the command line are added; a known one is scanned again", async () => {
    updateScanList([entry("known.invalid", { tagged: true }), entry("other.invalid")], []);
    whoisSays("No match for domain");
    const app = await open({ initialDomains: ["known.invalid"] });
    try {
      await app.until(() => list()["known.invalid"] === "available");
      expect(list()).toEqual({ "known.invalid": "available", "other.invalid": "taken" });
      expect(loadScanList()[0]!.tagged).toBe(true);
    } finally {
      app.ui.renderer.destroy();
    }
  }, 20_000);

  test("Backspace removes the selected domain, and the tagged ones after a yes", async () => {
    updateScanList(["a", "b", "c", "d"].map((n) => entry(`${n}.invalid`)), []);
    snipeDomain("b.invalid");
    const app = await open();
    try {
      expect(await app.press("t")).not.toContain("SNIPE LIST"); // which is shown first
      await app.press("j");
      expect(await app.backspace()).toContain("Removed b.invalid");
      expect(await app.frame()).toContain("still on the snipe list");
      expect(Object.keys(list())).toEqual(["a.invalid", "c.invalid", "d.invalid"]);

      await app.press(" "); // c, which took the place of b; then d is selected
      await app.press(" ");
      const question = await app.backspace();
      expect(question).toContain("Remove 2 tagged domains from the list?");
      expect(question).toContain("c.invalid");
      await app.press("n");
      expect(Object.keys(list())).toHaveLength(3);
      await app.backspace();
      await app.press("y");
      expect(Object.keys(list())).toEqual(["a.invalid"]);
      expect(await app.backspace()).toContain("IDLE");
      expect(await app.backspace()).toContain("Removed a.invalid");
      expect(list()).toEqual({});
    } finally {
      app.ui.renderer.destroy();
      removeSnipe("b.invalid");
    }
  }, 20_000);

  test("Shift+X removes only what the filter shows", async () => {
    updateScanList([entry("taken1.invalid"), entry("free.invalid", { status: "available" }), entry("taken2.invalid")], []);
    const app = await open();
    try {
      for (let i = 0; i < 3; i++) await app.press("s"); // available, expired, taken
      expect(await app.press("x", { shift: true })).toContain("Remove 2 taken domains from the list?");
      await app.press("y");
      expect(list()).toEqual({ "free.invalid": "available" });
    } finally {
      app.ui.renderer.destroy();
    }
  }, 20_000);

  test("u updates everything but never buys, even with --auto-register", async () => {
    updateScanList([entry("a.invalid"), entry("b.invalid", { status: "pending" })], []);
    whoisSays("No match for domain");
    const app = await open({ autoRegister: true });
    try {
      expect(await app.frame()).toContain("READY");
      await app.press("u");
      await app.backspace();
      expect(Object.keys(list())).toHaveLength(2); // nothing is removed during a scan
      await app.until(() => Object.values(list()).every((s) => s === "available"));
      await app.scanned();
      expect(api.count("domain.create")).toBe(0);
    } finally {
      app.ui.renderer.destroy();
    }
  }, 20_000);

  test("a long list scrolls with the selection", async () => {
    updateScanList(Array.from({ length: 60 }, (_, i) => entry(`d${i + 10}.invalid`)), []);
    const app = await open();
    try {
      expect(await app.frame()).not.toContain("d69.invalid");
      const last = await app.press("END");
      expect(await app.frame() + last).toContain("d69.invalid");
    } finally {
      app.ui.renderer.destroy();
    }
  }, 20_000);
});
