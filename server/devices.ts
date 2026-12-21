// Settings › Maintenance › Versions: which Dreamshift version runs where, per device of the person, and on which channel
// (stable, beta, edge). The server knows its own; the others tell it when they talk to it:
// - phones: GET /api/track (routes/update.ts), which every phone app calls at start with its platform and build (newer
//   builds also send `version`, `device` and `name`); the channel comes from the build (track.ts `phoneChannels`);
// - a Mac's service: the hello on the computer channel (macchannel.ts), with its version and channel;
// - a desktop app (Mac, Windows, Linux): POST /api/devices/seen from the page it shows (web/App.tsx), with its own
//   version, build and channel.
// Kept in <data>/seen-devices.json, per person; a device not heard from in 30 days drops off the list.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './store.ts';
import { CHANNELS, computerChannel, type Channel } from './serverupdate.ts';
import { desktopService } from './mode.ts';
import { clip } from '../web/imagerefs.ts';

import type { DeviceKind, SeenDevice } from '../web/devices.ts';

export type { DeviceKind, SeenDevice };
export const DEVICE_KINDS: readonly DeviceKind[] = ['server', 'computer', 'desktop', 'iphone', 'android'];


const FILE = path.join(DATA_DIR, 'seen-devices.json');
export const FRESH = 30 * 24 * 3600_000;
const MAX_PER_PERSON = 30;

type Book = Record<string, SeenDevice[]>;
const keyOf = (person: string | null) => person ?? '';

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? clip(v.trim(), max) : undefined);
const chan = (v: unknown): Channel | undefined => {
  const s = v === 'trunk' ? 'edge' : v;
  return CHANNELS.includes(s as Channel) ? (s as Channel) : undefined;
};

/** A device report cleaned up: only known kinds, short strings, a real build number and known channels. */
export function cleanDevice(input: Record<string, unknown>, now = Date.now()): SeenDevice | null {
  const kind = DEVICE_KINDS.includes(input.kind as DeviceKind) ? (input.kind as DeviceKind) : null;
  const id = str(input.id, 80);
  if (!kind || !id) return null;
  const build = Number(input.build);
  const channels = Array.isArray(input.channels) ? [...new Set(input.channels.map(chan).filter((c): c is Channel => !!c))] : [];
  const channel = chan(input.channel) ?? (channels.length === 1 ? channels[0] : undefined);
  const version = str(input.version, 40);
  return {
    id,
    kind,
    name: str(input.name, 80) ?? id,
    ...(version && /^[\w.+-]+$/.test(version) ? { version } : {}),
    ...(Number.isInteger(build) && build > 0 ? { build } : {}),
    ...(str(input.commit, 12) && /^[0-9a-f]{7,12}$/.test(String(input.commit)) ? { commit: String(input.commit) } : {}),
    ...(channel ? { channel } : channels.length ? { channels } : {}),
    at: now,
  };
}

/** The list with one device added or replaced (same kind and id), newest first, the stale and the surplus dropped. */
export function mergeSeen(list: SeenDevice[], d: SeenDevice, now = Date.now()): SeenDevice[] {
  // A phone that now sends its own id replaces the one row its older build had (id `ios` / `android`).
  const generic = (x: SeenDevice) => (x.kind === 'iphone' && x.id === 'ios') || (x.kind === 'android' && x.id === 'android');
  return [d, ...list.filter((x) => !(x.kind === d.kind && (x.id === d.id || (generic(x) && !generic(d)))))].filter((x) => now - x.at < FRESH).slice(0, MAX_PER_PERSON);
}

let book: Book | null = null;
let timer: NodeJS.Timeout | null = null;
function load(): Book {
  if (book) return book;
  try {
    const b = JSON.parse(fs.readFileSync(FILE, 'utf8')) as Book;
    book = b && typeof b === 'object' && !Array.isArray(b) ? b : {};
  } catch {
    book = {};
  }
  return book;
}
function saveSoon() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    try {
      fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(book ?? {}, null, 1));
      fs.renameSync(`${FILE}.tmp`, FILE);
    } catch {
      // the list comes back with the next report
    }
  }, 2_000);
  timer.unref?.();
}

/** A device told the server who it is. Written only when something changed or once an hour (the `at`). */
export function noteDevice(person: string | null, input: Record<string, unknown>, now = Date.now()): SeenDevice | null {
  const d = cleanDevice(input, now);
  if (!d) return null;
  const b = load();
  const list = b[keyOf(person)] ?? [];
  const old = list.find((x) => x.kind === d.kind && x.id === d.id);
  const same = old && JSON.stringify({ ...old, at: 0 }) === JSON.stringify({ ...d, at: 0 });
  if (same && now - old.at < 3600_000) return old;
  b[keyOf(person)] = mergeSeen(list, d, now);
  saveSoon();
  return d;
}

/** The person's devices heard from in the last 30 days, newest first. */
export function seenDevices(person: string | null, now = Date.now()): SeenDevice[] {
  return (load()[keyOf(person)] ?? []).filter((x) => now - x.at < FRESH);
}

/** Tests: start from an empty list. */
export function resetSeenForTests() {
  book = {};
}

/**
 * This computer's update channel: its channel file. The desktop app's own service has none until the app's first update
 * check writes it (a new install, or GitHub not answering then): it follows the channel its desktop app reports (POST
 * /api/devices/seen), not edge, which the person never picked (#5762). A checkout run by hand follows the trunk: edge.
 */
export function thisComputerChannel(person: string | null = null, file?: string): Channel {
  const own = file ? computerChannel(file) : computerChannel();
  if (own) return own;
  if (desktopService()) {
    const app = seenDevices(person).find((d) => d.kind === 'desktop' && d.channel)?.channel;
    if (app) return app;
  }
  return 'edge';
}
