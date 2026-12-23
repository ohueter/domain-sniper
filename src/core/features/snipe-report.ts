/**
 * The snipe list in words, for the dashboard and the weekly report.
 */

import type { Notification } from "./notify.js";
import type { SnipeTarget } from "./snipe.js";

const ACTIVE = ["watching", "expiring", "dropping", "registering"];
export const isActiveSnipe = (snipe: SnipeTarget) => ACTIVE.includes(snipe.status);

/** SQLite stores UTC without saying so. */
const toTime = (value: string) => new Date(value.endsWith("Z") ? value : `${value.replace(" ", "T")}Z`).getTime();

export function formatAgo(value: string | null, now = Date.now()): string {
  if (!value) return "not yet";
  const minutes = Math.floor((now - toTime(value)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

/** The engine is a separate program. It checks every domain at least once an hour, and new ones at once. */
export function isEngineOverdue(snipes: SnipeTarget[], now = Date.now()): boolean {
  const active = snipes.filter(isActiveSnipe);
  const minutesSince = (value: string) => (now - toTime(value)) / 60_000;
  const recentlyBusy = active.some((s) => s.lastChecked && minutesSince(s.lastChecked) < 5);
  return !recentlyBusy && active.some((s) => minutesSince(s.lastChecked ?? s.updatedAt) > (s.lastChecked ? 90 : 5));
}

/** The result of the last check in plain words. */
export function describeLastCheck({ lastStatus, checkCount }: SnipeTarget): string {
  const checks = `${checkCount} check${checkCount === 1 ? "" : "s"}`;
  if (!lastStatus) return "Not checked yet";
  const [, kind = "", detail = ""] = lastStatus.match(/^(error|reg-failed|reg-error|price-blocked): (.*)$/s) ?? [];
  if (kind === "error") return `${checks}, the last one failed: ${detail}`;
  if (kind) return `Free, but not bought: ${detail}`;
  return `${checks}, last result: ${lastStatus === "taken" ? "registered" : lastStatus}`;
}

const REPORT_WEEKDAY = 1; // Monday
const REPORT_HOUR = 9;

/** The latest moment at which a weekly report was due, in local time. */
export function lastReportTime(now = Date.now()): number {
  const due = new Date(now);
  due.setHours(REPORT_HOUR, 0, 0, 0);
  due.setDate(due.getDate() - ((due.getDay() - REPORT_WEEKDAY + 7) % 7));
  if (due.getTime() > now) due.setDate(due.getDate() - 7);
  return due.getTime();
}

/** Every domain is checked at least once an hour. */
const LATE_AFTER_MS = 2 * 3600_000;

function getProblem(snipe: SnipeTarget, now: number): string | null {
  const ago = formatAgo(snipe.lastChecked, now);
  if (now - toTime(snipe.lastChecked ?? snipe.updatedAt) > LATE_AFTER_MS) {
    return snipe.lastChecked ? `last checked ${ago}` : "never checked";
  }
  return /^(error|reg-)/.test(snipe.lastStatus ?? "") ? `${describeLastCheck(snipe)} (${ago})` : null;
}

function describeState({ status, expiryDate }: SnipeTarget): string {
  if (status === "dropping") return "about to be released";
  if (status === "expiring") return "expired";
  return expiryDate ? `registered until ${expiryDate.slice(0, 10)}` : "registered";
}

/** Services limit how long a message can be. Problems come first, so they are never cut. */
const MAX_REPORTED = 40;

/** @param fromEngine whether the engine itself sends it, which proves that it is running */
export function describeSnipes(snipes: SnipeTarget[], fromEngine: boolean, now = Date.now()): Notification {
  const active = snipes.filter(isActiveSnipe);
  const problems: string[] = [];
  const fine: string[] = [];
  for (const s of active) {
    const problem = getProblem(s, now);
    if (problem) problems.push(`⚠ ${s.domain}: ${problem}`);
    else if (!s.lastChecked) fine.push(`• ${s.domain}: just added`);
    else fine.push(`✓ ${s.domain}: ${describeState(s)}, checked ${formatAgo(s.lastChecked, now)}`);
  }
  const failed = snipes.filter((s) => s.status === "failed").map((s) => `✗ ${s.domain}: ${describeLastCheck(s)}`);

  const count = `${active.length} domain${active.length === 1 ? "" : "s"}`;
  const engineIsOff = !fromEngine && isEngineOverdue(snipes, now);
  const title = fromEngine ? `Weekly report: the snipe engine is running and watches ${count}.`
    : engineIsOff ? `⚠ The snipe engine does not seem to be running. ${count} on the snipe list.`
    : `${count} on the snipe list.`;

  const lines: string[] = [];
  let room = MAX_REPORTED;
  for (const [heading, group] of [["Needs attention:", problems], ["No longer watched:", failed], ["", fine]] as const) {
    const shown = group.slice(0, room);
    room -= shown.length;
    if (shown.length > 0) lines.push("", ...(heading ? [heading] : []), ...shown);
  }
  const hidden = active.length + failed.length - (MAX_REPORTED - room);
  if (hidden > 0) lines.push(`… and ${hidden} more`);

  return {
    domain: null, status: "report", message: [title, ...lines].join("\n"),
    domains: snipes.map(({ domain, status }) => ({ domain, status })),
  };
}
