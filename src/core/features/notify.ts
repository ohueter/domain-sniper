/**
 * Notifications. Every configured channel gets every notification.
 *
 * Channels are set in .env. The older notifications.webhookUrl setting of the config file
 * still works and is used in addition.
 */

import { execFile } from "child_process";
import { loadConfig } from "./config.js";
import { sendTelegram } from "./telegram.js";
import { detectWebhookService, sendWebhook, type WebhookPayload, type WebhookService } from "./webhooks.js";

export interface Notification {
  /** null if it is about several domains */
  domain: string | null;
  status: string;
  /** Complete sentence that is also understandable without domain and status. */
  message: string;
  /** For notifications about several domains */
  domains?: FoundDomain[];
}

export interface FoundDomain {
  domain: string;
  status: string;
}

export interface NotificationResult {
  channel: string;
  error?: string;
}

export interface NotifyOptions {
  /** Also show a desktop notification (macOS only). Default: true */
  desktop?: boolean;
  /** Replaces notifications.webhookUrl of the config file. */
  webhookUrl?: string;
  /** Called for every channel that did not get the notification. */
  onError?: (message: string) => void;
}

/** A single failed lookup is common, so notify only when several in a row failed. */
export const LOOKUP_FAILURES_BEFORE_NOTIFY = 3;

interface NotificationChannel {
  name: string;
  /** Throws if the notification was not delivered. */
  send: (notification: Notification) => Promise<void>;
}

const SERVICE_NAMES: Record<WebhookService, string> = { slack: "Slack", discord: "Discord", json: "Webhook" };

function webhookChannel(url: string, service: WebhookService): NotificationChannel {
  return {
    name: SERVICE_NAMES[service],
    send: async ({ domain, status, message, domains }) => {
      const payload: WebhookPayload = {
        domain, status, timestamp: new Date().toISOString(),
        details: { message, ...(domains ? { domains } : {}) },
      };
      const { success, error } = await sendWebhook(url, payload, service);
      // The address is a secret, and some errors quote it
      if (!success) throw new Error((error ?? "Unknown error").replaceAll(url, "(address hidden)"));
    },
  };
}

function telegramChannel(token: string, chatId: string): NotificationChannel {
  return {
    name: "Telegram",
    send: async ({ status, message }) => {
      if (!token || !chatId) throw new Error(`${token ? "TELEGRAM_CHAT_ID" : "TELEGRAM_BOT_TOKEN"} is not set`);
      await sendTelegram(token, chatId, `Domain Sniper: ${status.toUpperCase()}\n${message}`);
    },
  };
}

function getChannels(configWebhookUrl: string | null | undefined): NotificationChannel[] {
  const channels: NotificationChannel[] = [];
  const seen = new Set<string>();
  const addWebhook = (value: string | null | undefined, service?: WebhookService) => {
    const url = value?.trim();
    if (!url || seen.has(url)) return;
    seen.add(url);
    channels.push(webhookChannel(url, service ?? detectWebhookService(url)));
  };

  addWebhook(process.env.SLACK_WEBHOOK_URL, "slack");
  addWebhook(process.env.DISCORD_WEBHOOK_URL, "discord");
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim() ?? "";
  // Also with only one of them, so that the mistake is reported
  if (token || chatId) channels.push(telegramChannel(token, chatId));
  addWebhook(process.env.WEBHOOK_URL);
  addWebhook(configWebhookUrl);
  return channels;
}

/** Send a notification to all channels. Never throws; look at the results or use onError. */
export async function notify(
  notification: Notification,
  options: NotifyOptions = {}
): Promise<NotificationResult[]> {
  if (options.desktop !== false) showOnDesktop(notification.message);

  const channels = getChannels(options.webhookUrl ?? loadConfig().notifications?.webhookUrl);
  const results = await Promise.all(channels.map(async ({ name, send }): Promise<NotificationResult> => {
    try {
      await send(notification);
      return { channel: name };
    } catch (err: unknown) {
      return { channel: name, error: err instanceof Error ? err.message : "Unknown error" };
    }
  }));

  for (const { channel, error } of results) {
    if (error) options.onError?.(`${channel} notification failed: ${error}`);
  }
  return results;
}

const MAX_LISTED_DOMAINS = 40;

/** One notification for everything found, because services limit how many messages they accept. */
export function describeFound(found: FoundDomain[]): Notification {
  const [first] = found;
  if (first && found.length === 1) {
    return { ...first, message: `${first.domain} ${first.status === "expired" ? "has expired and may become available soon" : `is ${first.status}`}` };
  }
  const lines = found.slice(0, MAX_LISTED_DOMAINS).map((d) => `${d.domain}: ${d.status}`);
  if (found.length > lines.length) lines.push(`… and ${found.length - lines.length} more`);
  return { domain: null, status: "found", message: `${found.length} domains found:\n${lines.join("\n")}`, domains: found };
}

/** One notification for everything bought together. */
export function describeRegistered(bought: { domain: string; pending?: boolean }[], registrar: string): Notification {
  const [first] = bought;
  if (first && bought.length === 1) {
    const { domain, pending } = first;
    return pending
      ? { domain, status: "ordered", message: `${domain} has been ordered via ${registrar}, but the registry has not confirmed it yet and may still refuse. Check your account there in a few days.` }
      : { domain, status: "registered", message: `${domain} has been registered via ${registrar}!` };
  }
  const lines = bought.map(({ domain, pending }) => (pending ? `${domain} (ordered, not confirmed yet: check your account in a few days)` : domain));
  return {
    domain: null, status: "registered",
    message: `${bought.length} domains have been registered via ${registrar}:\n${lines.join("\n")}`,
    domains: bought.map(({ domain, pending }) => ({ domain, status: pending ? "ordered" : "registered" })),
  };
}

function showOnDesktop(message: string): void {
  if (process.platform !== "darwin") return;
  // The message is passed as an argument, so it cannot be run as a script
  execFile("osascript", [
    "-e", "on run argv",
    "-e", 'display notification (item 1 of argv) with title "Domain Sniper" sound name "Glass"',
    "-e", "end run",
    message,
  ], () => {});
}
