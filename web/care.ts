// Settings › Maintenance (docs/care.md): the pure parts of the section in web/App.tsx, tested in web/care.test.ts.
import type { UpdateChannel, VersionInfo } from "./api.ts";
import { t as tr } from "./i18n.ts";
import { agoText } from "./ago.ts";

export type CareReports = "issue" | "off";
export type CareFailure = {
  id: string;
  at: number;
  last: number;
  count: number;
  kind: "run-failed" | "gate-error" | "gate-timeout" | "paused" | "stuck" | "turn-error";
  task: string;
  title: string;
  job?: string;
  cron?: string;
  text: string;
  repair?: { state: "queued" | "started" | "dropped"; at: number; why?: string };
  cause?: "taskdesk" | "own" | "outside" | "unknown";
  note?: string;
  fixedAt?: number;
  report?: { at: number; via: "github" | "private"; url?: string; status?: string };
};
export type CareStatus = {
  settings: { repair: boolean; reports: CareReports };
  nightly: { available: boolean; on: boolean; taskId: string | null; cron?: string; nextRunAt?: number; lastRunAt?: number; last?: string; why?: string; summary?: string; summaryAt?: number };
  update: { mode: "server" | "computer"; installed?: boolean; auto?: boolean; state?: string; channel?: string; message?: string; version?: VersionInfo };
  summary: { total: number; open: number; fixed: number; repairs: number; reported: number; taskdesk: number };
  failures: CareFailure[];
  repo: string;
  github: string | null;
  sending: boolean;
};

/** The update channels in Settings › Maintenance (server and computer alike; scripts/update-channel.sh does the work).
 *  Labels and tips stay English here (ids, compared); the page translates them at render. */
export const CHANNEL_CHOICES: { id: UpdateChannel; label: string; tip: string }[] = [
  { id: "stable", label: "Stable", tip: "Releases only, the safest choice" }, // i18n-ignore
  { id: "beta", label: "Beta", tip: "Tested builds a few days before stable" }, // i18n-ignore
  { id: "edge", label: "Edge", tip: "Every change as it is merged, for the people who build Dreamshift" }, // i18n-ignore
];
/** A channel's name for a person (Stable, Beta, Edge); `trunk`, the old name of edge, reads Edge. */
export const channelName = (c?: string): string => CHANNEL_CHOICES.find((x) => x.id === (c === "trunk" ? "edge" : c))?.label ?? "Stable";

// English here; the page translates label and tip at render.
export const REPORT_CHOICES: { id: CareReports; label: string; tip: string }[] = [
  { id: "issue", label: "Issue", tip: "A GitHub issue for each problem in Dreamshift itself, masked, after a search for the same one (default)" }, // i18n-ignore
  { id: "off", label: "Off", tip: "Nothing leaves by itself; Report a bug (⇧Q) still works" }, // i18n-ignore
];

const KIND: Record<CareFailure["kind"], string> = {
  "run-failed": "Run failed",
  "gate-error": "Gate failed",
  "gate-timeout": "Gate too slow",
  paused: "Job paused",
  stuck: "Bot stuck",
  "turn-error": "Error",
};
export const kindLabel = (k: CareFailure["kind"]) => (KIND[k] ? tr(KIND[k]) : k);

/** The one-word state of a failure: fixed, repairing, reported, open. */
export function failureState(f: CareFailure): { text: string; tone: "ok" | "now" | "warn" | "muted" } {
  if (f.fixedAt) return { text: f.report ? tr("Fixed · reported") : tr("Fixed"), tone: "ok" };
  if (f.repair?.state === "started") return { text: tr("Repairing"), tone: "now" };
  if (f.repair?.state === "queued") return { text: tr("Repair waits"), tone: "now" };
  if (f.report) return { text: tr("Reported"), tone: "muted" };
  return { text: tr("Open"), tone: "warn" };
}

/** The update line: up to date, behind, failed or off (server or this computer). */
export function updateLine(u: CareStatus["update"]): { text: string; warn: boolean } {
  const behind = u.version?.behind;
  if (u.mode === "server" && u.installed === false) return { text: tr("Not set up on this server (one root command, see General)"), warn: true };
  if (u.state === "failed") return { text: u.message ? tr("The last update failed: {message}", { message: u.message }) : tr("The last update failed"), warn: true };
  if (u.mode === "server" && u.auto === false) return { text: tr("Automatic updates are off"), warn: true };
  if (behind && behind.commits > 0) {
    const gap = behind.commits === 1 ? tr("{n} change behind", { n: behind.commits }) : tr("{n} changes behind", { n: behind.commits });
    return { text: u.mode === "server" ? gap : tr("{gap}; this computer updates within 5 minutes", { gap }), warn: behind.stale };
  }
  return { text: u.mode === "server" && u.channel ? tr("Up to date · automatic · {channel}", { channel: channelName(u.channel).toLowerCase() }) : tr("Up to date · automatic"), warn: false };
}

/** What the last nightly care run did, in one line. */
export function nightlyLine(n: CareStatus["nightly"], now = Date.now()): string {
  if (!n.available) return n.why ? tr(n.why) : tr("Not on this install");
  if (!n.on) return tr("Off");
  // The words of every "how long ago" (agoText in web/ago.ts); the phones say the same (care.cases.json).
  const when = (t: number) => agoText(t, now);
  if (n.summary && n.summaryAt) return `${when(n.summaryAt)}: ${n.summary}`;
  if (n.lastRunAt) return `${when(n.lastRunAt)}${n.last ? `: ${n.last}` : ""}`;
  return tr("Not run yet; every night at 03:30");
}

/**
 * One track: SERVER = DESKTOP = MOBILE (docs/RELEASING.md "One track"). The warning when the desktop app is not on the
 * server's channel, or null when it is (or when there is nothing to compare: a browser, an older app).
 */
export function trackWarning(server?: string, desktop?: string | null): string | null {
  const s = server === "trunk" ? "edge" : server;
  const d = desktop === "trunk" ? "edge" : desktop;
  if (!s || !d || s === d) return null;
  return `This desktop app is on ${channelName(d)}, the server on ${channelName(s)}. Keep both on one track.`;
}
