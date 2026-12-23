// The server's state in a few words: the Server page of the phone apps (iPhone ServerView, Android ServerPage) and
// the desktop app's Settings › Environments › Connection. One rule, the same cases everywhere (serverinfo.cases.json, run by
// web/serverinfo.test.ts, ios/DreamshiftTests/ServerInfoTests.swift and Android's ServerInfoTest): change them together.

/** What the phone and the web know of a server's updates (GET /api/server-update, the fields the words need). */
export type UpdateFacts = { installed?: boolean; state?: string; pending?: boolean; auto?: boolean };
export type Tone = "ok" | "now" | "warn";
import { t as tr } from "./i18n.ts";

/** The update state as a badge: "Up to date", "Updating…", "New version waits", "Last update failed", … */
export function updateLabel(s: UpdateFacts | null | undefined): { text: string; tone: Tone } | null {
  const u = updateLabelEn(s);
  return u && { ...u, text: tr(u.text) };
}

/** The same in English (the words the rules compare). */
function updateLabelEn(s: UpdateFacts | null | undefined): { text: string; tone: Tone } | null {
  if (!s) return null;
  if (!s.installed) return { text: "Not set up", tone: "warn" }; // i18n-ignore (English for the rules; updateLabel translates)
  if (s.pending) return { text: "Starting…", tone: "now" }; // i18n-ignore (English for the rules; updateLabel translates)
  switch (s.state) {
    case "updating":
      return { text: "Updating…", tone: "now" }; // i18n-ignore (English for the rules; updateLabel translates)
    case "waiting":
      return { text: "New version waits", tone: "now" }; // i18n-ignore (English for the rules; updateLabel translates)
    case "failed":
      return { text: "Last update failed", tone: "warn" }; // i18n-ignore (English for the rules; updateLabel translates)
    case "off":
      return { text: "Paused", tone: "warn" }; // i18n-ignore (English for the rules; updateLabel translates)
    default:
      return { text: "Up to date", tone: "ok" }; // i18n-ignore (English for the rules; updateLabel translates)
  }
}

/** How far it is behind the newest Dreamshift of its channel; null when it is not behind (or nobody knows). */
export function behindLabel(b: { commits?: number } | null | undefined): string | null {
  const n = b?.commits ?? 0;
  if (n <= 0) return null;
  return n === 1 ? tr("{n} change behind", { n }) : tr("{n} changes behind", { n });
}

/** The Updates row's badge: the update state, and when the server says it is up to date but a newer version of its
 *  channel is out (the timer has not run yet, or automatic updates are paused), how far it is behind instead. */
export function updateBadge(f: { update?: UpdateFacts | null; behind?: { commits?: number } | null }): { text: string; tone: Tone } | null {
  const u = updateLabelEn(f.update);
  if (u && (u.text === "Up to date" || u.text === "Paused")) {
    const b = behindLabel(f.behind);
    if (b) return { text: b, tone: "now" };
  }
  return u && { ...u, text: tr(u.text) };
}

/** Update now only when it has something to do (Settings › Maintenance › Updates): a new version waits for working
 *  chats, the last update failed, or a newer version of the channel is out. Its label; null: no button (up to date,
 *  not set up, or an update already runs). */
export function updateNowLabel(f: { update?: UpdateFacts | null; behind?: { commits?: number } | null }): string | null {
  const u = f.update;
  if (!u?.installed || u.pending || u.state === "updating") return null;
  if (u.state === "waiting") return tr("Update now, chats resume");
  if (u.state === "failed") return tr("Try again");
  return (f.behind?.commits ?? 0) > 0 ? tr("Update now") : null;
}

/** The Settings row's short state: offline first, then an update that needs a look, then far behind, else Connected. */
export function serverSummary(f: { offline?: boolean; update?: UpdateFacts | null; behind?: { commits?: number; stale?: boolean } | null }): string {
  if (f.offline) return tr("Offline");
  const u = updateLabelEn(f.update);
  if (u && u.text !== "Up to date" && u.text !== "Not set up" && u.text !== "Paused") return tr(u.text);
  if (f.behind?.stale) return behindLabel(f.behind) ?? tr("Connected");
  return tr("Connected");
}

/**
 * An app's version as every app shows it (docs/RELEASING.md, "Version names"): the Dreamshift version, the same on the
 * server, the desktop app, the iPhone and Android, and the build that counts up per platform: "0.3.3 (build 195)".
 * Null without a version.
 */
export function appVersionLabel(version: string | null | undefined, build: string | number | null | undefined): string | null {
  if (!version) return null;
  return build === null || build === undefined || build === "" ? version : tr("{version} (build {build})", { version, build: String(build) });
}

/** The server's (or this computer's service's) version: the Dreamshift version and the commit it runs, its build. */
export function serverVersionLabel(version: string | null | undefined, commit: string | null | undefined): string | null {
  const c = commit ? commit.slice(0, 7) : "";
  if (!version) return c || null;
  return c ? `${version} · ${c}` : version;
}

/** The one command that sets the Dreamshift network up on a server (docs/mesh.md); web/Environments.tsx names it too. */
export const MESH_COMMAND = "sudo /opt/taskdesk-deploy/scripts/server/mesh.sh";

/** GET /api/me `meshSwitch` (server/meshswitch.ts): admins only. */
export type MeshSwitchFacts = { state?: string; reason?: string; at?: number };
export type MeshNotice = { title: string; text: string; command: string | null };

/**
 * The admins' notice at the top of the app about the server's automatic switch to the Dreamshift network
 * (scripts/server/mesh-auto.sh): why it is still missing, with the command to run, or, once, that it switched and the
 * phones and computers pair again. Null: nothing to show.
 */
export function meshNotice(s: MeshSwitchFacts | null | undefined): MeshNotice | null {
  if (s?.state === "switched") return { title: tr("This server now uses the Dreamshift network"), text: tr("Pair your phone and other computers again: Settings › Environments › Add"), command: null };
  if (s?.state !== "failed") return null;
  const reason =
    s.reason === "port443"
      ? tr("Port 443 is already used by another program")
      : s.reason === "noip"
        ? tr("The server has no public IPv4 address")
        : s.reason === "firewall"
          ? tr("Port 443 is blocked from outside by a firewall in front of the server")
          : tr("The server could not set up the Dreamshift network");
  return {
    title: tr("No Dreamshift network on this server"),
    text: tr("{reason}. Run this command on the server, then pair your phone and other computers again: Settings › Environments › Add", { reason }),
    command: MESH_COMMAND,
  };
}

/**
 * A shared server's one-time notice (GET /api/me `sharedChats`, server/teammatemsg.ts): teammates read your chats, and
 * what they send waits for your OK. Closed once, on all the person's devices. The same words on the phones
 * (ServerInfo.sharedChatsNotice). Null: nothing to show.
 */
export function sharedChatsNotice(on: boolean | undefined): MeshNotice | null {
  if (!on) return null;
  return { title: tr("Chats are shared on this server"), text: tr("Your teammates can read your chats and write in them. What they send waits for your OK: it reaches your agent only once you allow it."), command: null };
}
