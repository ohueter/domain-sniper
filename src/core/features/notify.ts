/**
 * Notifications. Every configured channel gets every notification.
 *
 * Channels are set in .env. The older notifications.webhookUrl setting of the config file
 * still works and is used in addition.
 */

import { execFile } from "child_process";
import { loadConfig } from "./config.js";
import { detectWebhookService, sendWebhook, type WebhookPayload, type WebhookService } from "./webhooks.js";

export interface Notification {
  domain: string;
  status: string;
  /** Complete sentence that is also understandable without domain and status. */
  message: string;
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

interface NotificationChannel {
  name: string;
  /** Throws if the notification was not delivered. */
  send: (notification: Notification) => Promise<void>;
}

const SERVICE_NAMES: Record<WebhookService, string> = { slack: "Slack", discord: "Discord", json: "Webhook" };

function webhookChannel(url: string, service: WebhookService): NotificationChannel {
  return {
    name: SERVICE_NAMES[service],
    send: async ({ domain, status, message }) => {
      const payload: WebhookPayload = { domain, status, timestamp: new Date().toISOString(), details: { message } };
      const { success, error } = await sendWebhook(url, payload, service);
      // The address is a secret, and some errors quote it
      if (!success) throw new Error((error ?? "Unknown error").replaceAll(url, "(address hidden)"));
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
