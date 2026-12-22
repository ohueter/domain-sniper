import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import type { RegistrarProvider } from "../registrar.js";
import { APP_DIR, CONFIG_FILE } from "../paths.js";

const CONFIG_DIR = APP_DIR;

export interface DomainSniperConfig {
  concurrency: number;
  rateLimitMs: number;
  defaultTldPreset: "popular" | "premium" | "startup" | "all";
  registrar: {
    provider: RegistrarProvider;
    apiKey: string;
    apiSecret: string;
    accountId: string;
    username: string;
    clientIp: string;
  } | null;
  notifications: {
    webhookUrl: string | null;
    emailTo: string | null;
    smtpHost: string | null;
    smtpPort: number;
    smtpUser: string | null;
    smtpPass: string | null;
  };
  watch: {
    intervalMs: number;
    desktopNotify: boolean;
  };
}

const DEFAULT_CONFIG: DomainSniperConfig = {
  concurrency: 5,
  rateLimitMs: 500,
  defaultTldPreset: "popular",
  registrar: null,
  notifications: {
    webhookUrl: null,
    emailTo: null,
    smtpHost: null,
    smtpPort: 587,
    smtpUser: null,
    smtpPass: null,
  },
  watch: {
    intervalMs: 3600000,
    desktopNotify: true,
  },
};

function ensureDir(): void {
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

export function loadConfig(): DomainSniperConfig {
  ensureDir();
  if (!existsSync(CONFIG_FILE)) return { ...DEFAULT_CONFIG };
  try {
    const content = readFileSync(CONFIG_FILE, "utf-8");
    const parsed = JSON.parse(content);
    return { ...DEFAULT_CONFIG, ...parsed };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(config: DomainSniperConfig): void {
  ensureDir();
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), "utf-8");
}

export function getConfigPath(): string {
  return CONFIG_FILE;
}

export function resetConfig(): void {
  saveConfig(DEFAULT_CONFIG);
}

const SECRET_KEYS = new Set(["webhookUrl", "smtpPass", "apiKey", "apiSecret"]);

/** Whether a key such as "notifications.webhookUrl" holds a secret. */
export function isSecretKey(key: string): boolean {
  return SECRET_KEYS.has(key.split(".").at(-1)!);
}

/** The config as JSON for display, without its secrets. */
export function formatConfig(config: DomainSniperConfig): string {
  return JSON.stringify(config, (key, value: unknown) => (isSecretKey(key) && value ? "(set, hidden)" : value), 2);
}
