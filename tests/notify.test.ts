import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { sendWebhook } from "../src/core/features/webhooks.js";

const SLACK = "https://hooks.slack.com/services/T0/B0/secret";
const DISCORD = "https://discord.com/api/webhooks/1/secret";
const OTHER = "https://example.org/hook";

const originalFetch = globalThis.fetch;
let sent: { url: string; body: any }[];
let answer: (url: string) => Response;

beforeEach(() => {
  sent = [];
  answer = () => new Response("ok");
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null });
    return answer(String(input));
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = originalFetch; });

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
