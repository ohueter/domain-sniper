import { test, expect, describe, beforeAll, beforeEach, afterAll, afterEach } from "bun:test";
import { closeDb, getAllSnipes, getState, removeSnipe, setDbPath, setState, updateSnipeCheck, updateSnipeStatus } from "../src/core/db.js";
import { SnipeEngine, snipeDomain, type SnipeTarget } from "../src/core/features/snipe.js";
import { describeSnipes, lastReportTime } from "../src/core/features/snipe-report.js";

const now = new Date(2030, 0, 9, 12).getTime(); // a Wednesday
const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const snipe = (domain: string, change: Partial<SnipeTarget> = {}): SnipeTarget => ({
  domain, maxPrice: null, expiryDate: null, status: "watching", phase: "hourly",
  checkCount: 9, lastChecked: minutesAgo(12), lastStatus: "taken", updatedAt: minutesAgo(12), ...change,
});

test("the report is due on Mondays at 9:00 local time", () => {
  const monday = new Date(2030, 0, 7, 9).getTime();
  const lastMonday = new Date(2029, 11, 31, 9).getTime();
  expect(lastReportTime(now)).toBe(monday);
  expect(lastReportTime(monday)).toBe(monday);
  expect(lastReportTime(monday - 1)).toBe(lastMonday);
  expect(lastReportTime(new Date(2030, 0, 6, 23, 59).getTime())).toBe(lastMonday); // Sunday
});

describe("text", () => {
  test("problems first, then what is no longer watched, then the rest", () => {
    const { message, domains } = describeSnipes([
      snipe("fine.de"),
      snipe("dated.com", { expiryDate: "2031-02-03T00:00:00Z" }),
      snipe("soon.com", { status: "dropping" }),
      snipe("new.com", { lastChecked: null, lastStatus: null, updatedAt: minutesAgo(1) }),
      snipe("broken.md", { lastStatus: "error: timeout" }),
      snipe("forgotten.com", { lastChecked: minutesAgo(300) }),
      snipe("pricey.io", { status: "failed", lastStatus: "price-blocked: costs 45 EUR" }),
      snipe("mine.cx", { status: "registered" }),
    ], true, now);
    expect(message.split("\n")).toEqual([
      "Weekly report: the snipe engine is running and watches 6 domains.",
      "",
      "Needs attention:",
      "⚠ broken.md: 9 checks, the last one failed: timeout (12m ago)",
      "⚠ forgotten.com: last checked 5h ago",
      "",
      "No longer watched:",
      "✗ pricey.io: Free, but not bought: costs 45 EUR",
      "",
      "✓ fine.de: registered, checked 12m ago",
      "✓ dated.com: registered until 2031-02-03, checked 12m ago",
      "✓ soon.com: about to be released, checked 12m ago",
      "• new.com: just added",
    ]);
    expect(domains).toHaveLength(8);
  });

  test("a report sent by hand does not claim that the engine is running", () => {
    expect(describeSnipes([snipe("a.com")], false, now).message).toStartWith("1 domain on the snipe list.");
    expect(describeSnipes([snipe("a.com", { lastChecked: minutesAgo(300) })], false, now).message).toStartWith("⚠ The snipe engine does not seem to be running.");
    expect(describeSnipes([], false, now).message).toBe("0 domains on the snipe list.");
  });

  test("a long list is cut, but not its problems", () => {
    const many = Array.from({ length: 60 }, (_, i) => snipe(`d${i}.com`));
    const { message } = describeSnipes([...many, snipe("broken.md", { lastStatus: "error: timeout" })], true, now);
    expect(message).toContain("broken.md");
    expect(message).toEndWith("… and 21 more");
    expect(message.length).toBeLessThan(4000);
  });
});

describe("the engine", () => {
  const originalFetch = globalThis.fetch;
  const saved = { ...process.env };
  const services = ["SLACK_WEBHOOK_URL", "DISCORD_WEBHOOK_URL", "WEBHOOK_URL", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"];
  let sent: string[];
  let answer: () => Response;
  const engine = () => {
    const e = new SnipeEngine({ registrarConfig: null }) as any;
    e._running = true;
    return e as { reportIfDue(): Promise<void>; nextReportAttempt: number };
  };

  beforeAll(() => { setDbPath(":memory:"); });
  afterAll(() => { Object.assign(process.env, saved); globalThis.fetch = originalFetch; closeDb(); });
  beforeEach(() => {
    for (const name of services) delete process.env[name];
    process.env.WEBHOOK_URL = "https://example.org/hook";
    sent = [];
    answer = () => new Response("ok");
    globalThis.fetch = (async (_url: string, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body)).details.message); return answer(); }) as unknown as typeof fetch;
    snipeDomain("a.com");
    updateSnipeCheck("a.com", "taken");
  });
  afterEach(() => { for (const { domain } of getAllSnipes()) removeSnipe(domain); });

  test("waits for the first Monday, then sends one report a week, also after a restart", async () => {
    await engine().reportIfDue();
    expect(sent).toHaveLength(0);
    expect(Number(getState("last_snipe_report"))).toBeGreaterThan(Date.now() - 5000);

    setState("last_snipe_report", String(lastReportTime() - 1));
    await engine().reportIfDue();
    await engine().reportIfDue();
    expect(sent).toEqual([expect.stringContaining("the snipe engine is running and watches 1 domain.")]);
  });

  test("tries again an hour after nothing could be delivered", async () => {
    const due = String(lastReportTime() - 1);
    setState("last_snipe_report", due);
    answer = () => new Response("down", { status: 400 });
    const e = engine();
    await e.reportIfDue();
    const attempts = sent.length;
    expect(attempts).toBeGreaterThan(0);
    await e.reportIfDue();
    expect(sent).toHaveLength(attempts); // not every 30 seconds
    expect(getState("last_snipe_report")).toBe(due);

    e.nextReportAttempt = 0;
    answer = () => new Response("ok");
    await e.reportIfDue();
    expect(sent).toHaveLength(attempts + 1);
    expect(getState("last_snipe_report")).not.toBe(due);
  });

  test("sends nothing without active snipes", async () => {
    setState("last_snipe_report", String(lastReportTime() - 1));
    updateSnipeStatus("a.com", "cancelled");
    await engine().reportIfDue();
    expect(sent).toHaveLength(0);
  });
});
