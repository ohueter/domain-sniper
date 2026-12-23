import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { describeFound, describeRegistered, notify } from "../src/core/features/notify.js";
import { findTelegramChats, waitForTelegramChats } from "../src/core/features/telegram.js";
import { detectWebhookService, sendWebhook } from "../src/core/features/webhooks.js";

const SLACK = "https://hooks.slack.com/services/T0/B0/secret";
const DISCORD = "https://discord.com/api/webhooks/1/secret";
const OTHER = "https://example.org/hook";
const TOKEN = "123456:abc-DEF_1";

const VARIABLES = ["SLACK_WEBHOOK_URL", "DISCORD_WEBHOOK_URL", "WEBHOOK_URL", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"];

const savedEnv = { ...process.env };
const originalFetch = globalThis.fetch;
let sent: { url: string; body: any }[];
let answer: (url: string) => Response;

beforeEach(() => {
  for (const name of VARIABLES) delete process.env[name]; // the developer's own .env
  sent = [];
  answer = () => new Response("ok");
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null });
    return answer(String(input));
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const name of VARIABLES) delete process.env[name];
  Object.assign(process.env, savedEnv);
});

/** Without desktop notification and without the config file of the developer. */
const send = (options: Parameters<typeof notify>[1] = {}) =>
  notify({ domain: "a.com", status: "available", message: "a.com is available" }, { desktop: false, webhookUrl: "", ...options });

describe("webhook messages", () => {
  const payload = {
    domain: "a.com", status: "failed", timestamp: "2026-01-01T00:00:00.000Z",
    details: { message: "a.com was not bought: price <20> & more" },
  };

  test("Slack and Discord show the reason, not only the status", async () => {
    await sendWebhook(SLACK, payload);
    expect(sent[0]!.body.text).toBe("*Domain Sniper: FAILED*\na.com was not bought: price &lt;20&gt; &amp; more");
    await sendWebhook(DISCORD, payload);
    expect(sent[1]!.body.embeds[0]).toMatchObject({
      title: "Domain Sniper: FAILED", description: "a.com was not bought: price <20> & more",
    });
  });

  test("other webhooks get the plain data", async () => {
    await sendWebhook(OTHER, payload);
    expect(sent[0]!.body).toEqual(payload);
  });

  test("very long messages are shortened instead of being rejected", async () => {
    await sendWebhook(DISCORD, { ...payload, details: { message: "x".repeat(9000) } });
    expect(sent[0]!.body.embeds[0].description.length).toBeLessThan(4096);
  });
});

describe("channels", () => {
  test("sends to every service that is set, each in its own format", async () => {
    Object.assign(process.env, { SLACK_WEBHOOK_URL: SLACK, DISCORD_WEBHOOK_URL: DISCORD, WEBHOOK_URL: OTHER });
    expect(await send()).toEqual([{ channel: "Slack" }, { channel: "Discord" }, { channel: "Webhook" }]);
    expect(sent.map((s) => s.url)).toEqual([SLACK, DISCORD, OTHER]);
    expect(sent[0]!.body.text).toContain("a.com is available");
    expect(sent[1]!.body.embeds[0].description).toBe("a.com is available");
    expect(sent[2]!.body).toMatchObject({ domain: "a.com", status: "available", details: { message: "a.com is available" } });
  });

  test("does nothing when no service is set", async () => {
    process.env.SLACK_WEBHOOK_URL = " ";
    expect(await send()).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("the address from the config file still works, but is not used twice", async () => {
    await send({ webhookUrl: SLACK });
    expect(sent[0]!.body.text).toContain("a.com is available");
    process.env.SLACK_WEBHOOK_URL = SLACK;
    await send({ webhookUrl: SLACK });
    expect(sent.length).toBe(2);
  });

  test("recognizes services by host name only", () => {
    expect(detectWebhookService(SLACK)).toBe("slack");
    expect(detectWebhookService(DISCORD)).toBe("discord");
    expect(detectWebhookService("https://discordapp.com/api/webhooks/1/x")).toBe("discord");
    expect(detectWebhookService("https://example.org/?to=hooks.slack.com")).toBe("json");
    expect(detectWebhookService("not a url")).toBe("json");
  });

  test("reports failures without the secret address, and still tries the others", async () => {
    Object.assign(process.env, { SLACK_WEBHOOK_URL: SLACK, DISCORD_WEBHOOK_URL: DISCORD });
    answer = (url) => new Response("no", { status: url === SLACK ? 404 : 200 });
    const errors: string[] = [];
    expect(await send({ onError: (e) => errors.push(e) })).toEqual([{ channel: "Slack", error: "HTTP 404" }, { channel: "Discord" }]);
    expect(errors).toEqual(["Slack notification failed: HTTP 404"]);

    answer = (url) => { throw new Error(`cannot reach ${url}`); };
    expect((await send())[0]!.error).toBe("cannot reach (address hidden)");
  });
});

describe("Telegram", () => {
  const telegramError = (status: number, body: object) => () => Response.json({ ok: false, error_code: status, ...body }, { status });

  test("sends a plain message through the bot", async () => {
    Object.assign(process.env, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "-1001234" });
    answer = () => Response.json({ ok: true, result: {} });
    expect(await send()).toEqual([{ channel: "Telegram" }]);
    expect(sent[0]!.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(sent[0]!.body).toEqual({
      chat_id: "-1001234", text: "Domain Sniper: AVAILABLE\na.com is available", link_preview_options: { is_disabled: true },
    });
  });

  test("reports a missing or invalid setting without sending anything", async () => {
    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    expect((await send())[0]!.error).toBe("TELEGRAM_CHAT_ID is not set");
    Object.assign(process.env, { TELEGRAM_BOT_TOKEN: "../evil", TELEGRAM_CHAT_ID: "1" });
    expect((await send())[0]!.error).toContain("is not a bot token");
    delete process.env.TELEGRAM_BOT_TOKEN;
    expect((await send())[0]!.error).toBe("TELEGRAM_BOT_TOKEN is not set");
    expect(sent).toEqual([]);
  });

  test("lists the chats the bot heard from", async () => {
    const channel = { id: -1001234, type: "channel", title: "Alerts\u001b[31m" };
    answer = () => Response.json({ ok: true, result: [
      { update_id: 1, my_chat_member: { chat: channel } },
      { update_id: 2, channel_post: { chat: channel, text: "hi" } },
      { update_id: 3, message: { chat: { id: 42, type: "private", first_name: "Kim" } } },
      { update_id: 4, poll: {} },
    ] });
    expect(await findTelegramChats(TOKEN)).toEqual([
      { id: -1001234, type: "channel", name: "Alerts[31m" },
      { id: 42, type: "private", name: "Kim" },
    ]);
  });

  test("waits until the bot hears from a chat, but not forever", async () => {
    const chat = { id: 42, type: "private", first_name: "Kim" };
    answer = () => Response.json({ ok: true, result: sent.length < 3 ? [] : [{ update_id: 1, message: { chat } }] });
    expect(await waitForTelegramChats(TOKEN, 1000, 5)).toEqual([{ id: 42, type: "private", name: "Kim" }]);
    expect(sent.length).toBe(3);

    answer = () => Response.json({ ok: true, result: [] });
    expect(await waitForTelegramChats(TOKEN, 20, 5)).toEqual([]);
  });

  test("explains errors from Telegram, and never shows the token", async () => {
    Object.assign(process.env, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "1" });
    answer = telegramError(401, { description: "Unauthorized" });
    expect((await send())[0]!.error).toBe("Unauthorized — check TELEGRAM_BOT_TOKEN");
    answer = telegramError(400, { description: "Bad Request: chat not found" });
    expect((await send())[0]!.error).toContain("check TELEGRAM_CHAT_ID");
    answer = telegramError(400, { description: "upgraded", parameters: { migrate_to_chat_id: -1005 } });
    expect((await send())[0]!.error).toContain("TELEGRAM_CHAT_ID=-1005");
    answer = (url) => { throw new Error(`cannot reach ${url}`); };
    expect((await send())[0]!.error).toBe("cannot reach https://api.telegram.org/bot(token hidden)/sendMessage");
  });
});

describe("describeFound", () => {
  test("one domain is described in a sentence", () => {
    expect(describeFound([{ domain: "a.com", status: "available" }])).toEqual({ domain: "a.com", status: "available", message: "a.com is available" });
    expect(describeFound([{ domain: "a.com", status: "expired" }]).message).toContain("has expired");
  });

  test("several domains share one notification, and long lists are cut", () => {
    const found = Array.from({ length: 100 }, (_, i) => ({ domain: `d${i}.com`, status: "available" }));
    const { domain, message, domains } = describeFound(found);
    expect(domain).toBeNull();
    expect(message).toStartWith("100 domains found:\nd0.com: available\n");
    expect(message).toEndWith("… and 60 more");
    expect(domains).toHaveLength(100);
  });
});

test("describeRegistered shares one notification for everything bought together", () => {
  expect(describeRegistered([{ domain: "a.com" }], "inwx")).toEqual({ domain: "a.com", status: "registered", message: "a.com has been registered via inwx!" });
  expect(describeRegistered([{ domain: "a.com" }, { domain: "b.com" }], "inwx")).toMatchObject({ domain: null, message: "2 domains have been registered via inwx:\na.com\nb.com" });
});

test("describeRegistered does not promise what the registry has not confirmed", () => {
  const order = { domain: "a.md", pending: true };
  expect(describeRegistered([order], "inwx")).toMatchObject({ status: "ordered", message: expect.stringContaining("not confirmed it yet") });
  expect(describeRegistered([order, { domain: "b.com" }], "inwx").message).toMatch(/a\.md \(ordered, not confirmed yet.*\nb\.com$/);
});
