export interface WebhookPayload {
  domain: string | null; // null if it is about several domains
  status: string;
  timestamp: string;
  details?: Record<string, unknown>;
}

export type WebhookService = "slack" | "discord" | "json";

export function detectWebhookService(url: string): WebhookService {
  const host = URL.canParse(url) ? new URL(url).hostname : "";
  if (host === "hooks.slack.com") return "slack";
  if (/(^|\.)(discord|discordapp)\.com$/.test(host)) return "discord";
  return "json";
}

const DISCORD_COLORS: Record<string, number> = {
  available: 0x00e88f,
  registered: 0x00e88f,
  expired: 0xf5c542,
  failed: 0xe5484d,
};

// Discord and Telegram allow 4096 characters, and Slack recommends at most 4000
const MAX_TEXT_LENGTH = 3500;

export function shortenText(text: string): string {
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…` : text;
}

function payloadText(payload: WebhookPayload): string {
  const message = payload.details?.message;
  return shortenText(typeof message === "string" && message ? message : `${payload.domain} is now ${payload.status}`);
}

export async function sendWebhook(
  url: string,
  payload: WebhookPayload,
  service: WebhookService = detectWebhookService(url)
): Promise<{ success: boolean; error?: string }> {
  try {
    const title = `Domain Sniper: ${payload.status.toUpperCase()}`;

    let body: string;

    if (service === "slack") {
      // Slack treats these three characters as markup
      const text = payloadText(payload).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      body = JSON.stringify({ text: `*${title}*\n${text}` });
    } else if (service === "discord") {
      body = JSON.stringify({
        embeds: [{
          title,
          description: payloadText(payload),
          color: DISCORD_COLORS[payload.status] ?? 0x5c9cf5,
          timestamp: payload.timestamp,
        }],
      });
    } else {
      body = JSON.stringify(payload);
    }

    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(10000),
    });

    if (!resp.ok) {
      return { success: false, error: `HTTP ${resp.status}` };
    }
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : "Webhook failed" };
  }
}

export async function sendEmailAlert(
  config: { host: string; port: number; user: string; pass: string; to: string },
  payload: WebhookPayload
): Promise<{ success: boolean; error?: string }> {
  // Use Bun's built-in TCP for basic SMTP
  try {
    const socket = await Bun.connect({
      hostname: config.host,
      port: config.port,
      socket: {
        data(_socket, _data) { /* consume responses */ },
        open(socket) {
          // Simple SMTP sequence
          setTimeout(() => {
            socket.write(`EHLO domain-sniper\r\n`);
            setTimeout(() => {
              socket.write(`AUTH LOGIN\r\n`);
              setTimeout(() => {
                socket.write(`${btoa(config.user)}\r\n`);
                setTimeout(() => {
                  socket.write(`${btoa(config.pass)}\r\n`);
                  setTimeout(() => {
                    socket.write(`MAIL FROM:<${config.user}>\r\n`);
                    setTimeout(() => {
                      socket.write(`RCPT TO:<${config.to}>\r\n`);
                      setTimeout(() => {
                        socket.write(`DATA\r\n`);
                        setTimeout(() => {
                          const msg = [
                            `From: Domain Sniper <${config.user}>`,
                            `To: ${config.to}`,
                            `Subject: Domain Alert: ${payload.domain} is ${payload.status}`,
                            `Content-Type: text/plain; charset=utf-8`,
                            ``,
                            `Domain Sniper Alert`,
                            ``,
                            `Domain: ${payload.domain}`,
                            `Status: ${payload.status.toUpperCase()}`,
                            `Time: ${payload.timestamp}`,
                            ``,
                            `---`,
                            `Sent by Domain Sniper`,
                          ].join("\r\n");
                          socket.write(`${msg}\r\n.\r\n`);
                          setTimeout(() => {
                            socket.write(`QUIT\r\n`);
                            socket.end();
                          }, 500);
                        }, 500);
                      }, 500);
                    }, 500);
                  }, 500);
                }, 500);
              }, 500);
            }, 500);
          }, 500);
        },
        close() {},
        error() {},
      },
    });
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : "Email send failed" };
  }
}
