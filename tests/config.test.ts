import { test, expect } from "bun:test";
import { formatConfig, isSecretKey, type DomainSniperConfig } from "../src/core/features/config.js";

test("showing the config hides secrets, but shows whether they are set", () => {
  const config = {
    concurrency: 5,
    registrar: { provider: "godaddy", apiKey: "KEY-1", apiSecret: "" },
    notifications: { webhookUrl: "https://hooks.slack.com/services/KEY-2", smtpPass: null, smtpPort: 587 },
  } as unknown as DomainSniperConfig;
  const shown = formatConfig(config);
  expect(shown).not.toContain("KEY-");
  expect(JSON.parse(shown)).toEqual({
    concurrency: 5,
    registrar: { provider: "godaddy", apiKey: "(set, hidden)", apiSecret: "" },
    notifications: { webhookUrl: "(set, hidden)", smtpPass: null, smtpPort: 587 },
  });
  expect(isSecretKey("notifications.webhookUrl")).toBe(true);
  expect(isSecretKey("concurrency")).toBe(false);
});
