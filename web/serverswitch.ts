// The server switcher's rules in the browser (no desktop app): the saved servers live in this origin's localStorage
// (`taskdesk.servers`), the current origin is always one of them, and a switch hands the list to the other origin in
// the URL fragment (#td-servers=<base64url JSON>), which merges it into its own list and takes it out of the URL.
// The desktop app keeps its list in server.json instead (electron/servers.cjs); both use the rules of servers.ts.
import { removeServer, serverKey, serverLabels, upsertServer } from "./servers.ts";
import { altGrText } from "./keys.ts";
import { clip } from "./imagerefs.ts";

/** One saved server in the browser: servers.ts's entry plus where it is. */
export type StoredServer = { id: string; name: string; host: string; url: string };
/** What the switcher shows (the desktop app's preload `servers()` gives the same). */
export type ServerItem = {
  id: string;
  name: string;
  host: string;
  current: boolean;
  /** Tasks that need the person on that server (desktop app only: its watcher of the other servers, electron/watch.cjs). */
  needs?: number;
};
export type ServerList = { list: ServerItem[]; current: string | null };

export const STORE_KEY = "taskdesk.servers";
export const HANDOVER = "td-servers";

// servers.ts keeps every field of an entry; its type only names the shared ones.
const upsert = (list: StoredServer[], add: StoredServer) => upsertServer(list, add) as StoredServer[];

/** The n-th saved server the key asks for (^?1 - ^?9, Ctrl+Alt outside the Mac), or null: other keys and AltGr digits (typing). */
export function serverSwitchIndex(e: { key: string; code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; getModifierState?: (k: string) => boolean }): number | null {
  if (!(e.metaKey || e.ctrlKey) || !e.altKey || e.shiftKey || altGrText(e) || !/^Digit[1-9]$/.test(e.code)) return null;
  return Number(e.code.slice(5));
}

/** A typed address as a server origin (https when no scheme is given); throws on anything that is not http(s). */
export function normalizeAddress(input: string): string {
  let s = String(input ?? "").trim();
  if (!s) throw new Error("Type the server's address."); // i18n-ignore (ServerSwitch.tsx translates it where it shows)
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error("This is not a web address."); // i18n-ignore (ServerSwitch.tsx translates it where it shows)
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("The address must start with https:// or http://."); // i18n-ignore (ServerSwitch.tsx translates it where it shows)
  if (u.username || u.password) throw new Error("The address must not hold a name or password."); // i18n-ignore (ServerSwitch.tsx translates it where it shows)
  return u.origin;
}

/** A browser entry for an origin. */
export function entryFor(origin: string, name = ""): StoredServer {
  const url = new URL(origin).origin;
  return { id: serverKey(url), name: clip(String(name || ""), 80), host: new URL(url).host, url };
}

/** The saved list as stored (JSON text, or anything else: an empty list); entries without a valid address are dropped. */
export function readStore(raw: unknown): StoredServer[] {
  let data: unknown = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(data)) return [];
  let out: StoredServer[] = [];
  for (const e of data) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    try {
      out = upsert(out, entryFor(normalizeAddress(String(r.url ?? "")), typeof r.name === "string" ? r.name : ""));
    } catch {
      // not a server address: left out
    }
  }
  return out;
}

/** The list with this origin in it (its name, when known, updated). */
export function withHere(list: StoredServer[], origin: string, name = ""): StoredServer[] {
  return upsert(list, entryFor(origin, name));
}

/** Another origin's list merged into mine: new ones at the end, known ones keep their place (a name fills a gap). */
export function mergeStores(mine: StoredServer[], theirs: StoredServer[]): StoredServer[] {
  let out = mine;
  for (const s of theirs) {
    const known = out.find((x) => x.id === s.id);
    out = upsert(out, { ...s, name: known?.name || s.name });
  }
  return out;
}

const b64url = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64url = (text: string) => {
  const s = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

/**
 * The fragment that hands the list to another origin: td-servers=<base64url of {from, servers: [{name, url}]}>, `from`
 * the origin it comes from. Only the list goes over, nothing else.
 */
export function encodeHandover(list: StoredServer[], from: string): string {
  return `${HANDOVER}=${b64url(JSON.stringify({ from: entryFor(from).url, servers: list.map((s) => ({ name: s.name, url: s.url })) }))}`;
}

/**
 * A list handed over in this page's fragment: where it says it came from, the servers in it, and the fragment without
 * it (to put back with history.replaceState). Null when there is none; a broken one gives no list (the fragment still goes).
 */
export function takeHandover(hash: string): { from: string | null; list: StoredServer[]; hash: string } | null {
  const raw = String(hash || "").replace(/^#/, "");
  const parts = raw ? raw.split("&") : [];
  const i = parts.findIndex((p) => p.startsWith(`${HANDOVER}=`));
  if (i < 0) return null;
  let from: string | null = null;
  let list: StoredServer[] = [];
  try {
    const data = JSON.parse(unb64url(parts[i].slice(HANDOVER.length + 1))) as { from?: unknown; servers?: unknown };
    from = typeof data?.from === "string" ? normalizeAddress(data.from) : null;
    list = from ? readStore(data.servers) : [];
  } catch {
    from = null;
    list = [];
  }
  const rest = parts.filter((_, j) => j !== i).join("&");
  return { from, list, hash: rest ? `#${rest}` : "" };
}

/**
 * Whether a handed-over list may go into this origin's list. Any page can link here with a fragment, so a list counts
 * only when it came from our own switch on a server of the list: the page that sent the person here (document.referrer,
 * an origin) is the list's `from` and in the list. Then: "merge" when that server is already one of mine, "ask" when it
 * is new (the person says yes first), else "ignore" (the fragment just goes).
 */
export function handoverTrust(got: { from: string | null; list: StoredServer[] } | null, referrer: string, mine: StoredServer[]): "merge" | "ask" | "ignore" {
  if (!got?.from || !got.list.length) return "ignore";
  let ref: string;
  try {
    ref = normalizeAddress(new URL(referrer).origin);
  } catch {
    return "ignore";
  }
  const from = serverKey(got.from);
  if (serverKey(ref) !== from || !got.list.some((s) => s.id === from)) return "ignore";
  return mine.some((s) => s.id === from) ? "merge" : "ask";
}

/** Where a switch goes: the other origin with the whole list handed over (from this origin). */
export function switchHref(target: StoredServer, list: StoredServer[], from: string): string {
  return `${target.url}/#${encodeHandover(list, from)}`;
}

/** The list as the switcher shows it: names by serverLabels, this origin marked current. */
export function browserView(list: StoredServer[], origin: string): ServerList {
  const here = serverKey(origin);
  const labels = serverLabels(list);
  return { list: list.map((s, i) => ({ id: s.id, name: labels[i], host: s.host, current: s.id === here })), current: list.some((s) => s.id === here) ? here : null };
}

/** Forget a saved server; never this origin itself (the page shows it: it is always in the list). */
export function forget(list: StoredServer[], origin: string, id: string): StoredServer[] {
  if (id === serverKey(origin)) return list;
  return removeServer(list, serverKey(origin), id).list;
}
