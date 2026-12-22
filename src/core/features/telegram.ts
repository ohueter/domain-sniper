/**
 * Telegram bot messages. Docs: https://core.telegram.org/bots/api
 */

import { shortenText } from "./webhooks.js";

interface TelegramResponse<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: { migrate_to_chat_id?: number };
}

async function callTelegram<T>(token: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  // The token becomes part of the address, so do not accept just anything
  if (!/^\d+:[\w-]+$/.test(token)) {
    throw new Error("TELEGRAM_BOT_TOKEN is not a bot token (it looks like 123456789:AbC…)");
  }
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  }).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : "Request failed";
    throw new Error(message.replaceAll(token, "(token hidden)"));
  });

  const body = (await resp.json().catch(() => null)) as TelegramResponse<T> | null;
  if (body?.ok) return body.result as T;

  const reason = body?.description ?? `HTTP ${resp.status}`;
  const newId = body?.parameters?.migrate_to_chat_id;
  if (newId !== undefined) throw new Error(`${reason} — set TELEGRAM_CHAT_ID=${newId}`);
  if (resp.status === 401 || resp.status === 404) throw new Error(`${reason} — check TELEGRAM_BOT_TOKEN`);
  if (reason.includes("chat not found")) {
    throw new Error(`${reason} — check TELEGRAM_CHAT_ID, and that you started the bot or added it to the channel`);
  }
  throw new Error(reason);
}

/** chatId is a numeric ID or the @name of a public channel. Throws if the message was not accepted. */
export async function sendTelegram(token: string, chatId: string, text: string): Promise<void> {
  await callTelegram(token, "sendMessage", {
    chat_id: chatId,
    text: shortenText(text), // no parse_mode: plain text needs no escaping
    link_preview_options: { is_disabled: true },
  });
}

export interface TelegramChat {
  id: number;
  type: string;
  name: string;
}

interface RawChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
  first_name?: string;
}

/**
 * Chats the bot heard from in the last 24 hours (Telegram keeps updates no longer), to look
 * up the chat ID. Does not work while a webhook is set for the bot.
 */
export async function findTelegramChats(token: string): Promise<TelegramChat[]> {
  const updates = await callTelegram<Record<string, { chat?: RawChat } | undefined>[]>(token, "getUpdates");
  const chats = new Map<number, TelegramChat>();
  for (const update of updates) {
    const chat = (update.channel_post ?? update.message ?? update.my_chat_member)?.chat;
    if (!chat) continue;
    const name = chat.title ?? chat.username ?? chat.first_name ?? "";
    // Anyone can choose their name, so keep control characters out of the terminal
    chats.set(chat.id, { id: chat.id, type: chat.type, name: name.replace(/\p{C}/gu, "") });
  }
  return [...chats.values()];
}

/** The user name of the bot, without the @. */
export async function getTelegramBotName(token: string): Promise<string> {
  return (await callTelegram<{ username: string }>(token, "getMe")).username;
}

/** Wait until the bot hears from at least one chat. Returns an empty list after the time is up. */
export async function waitForTelegramChats(token: string, maxWaitMs: number, intervalMs = 2000): Promise<TelegramChat[]> {
  const end = Date.now() + maxWaitMs;
  for (;;) {
    const chats = await findTelegramChats(token);
    if (chats.length > 0 || Date.now() + intervalMs > end) return chats;
    await Bun.sleep(intervalMs);
  }
}
