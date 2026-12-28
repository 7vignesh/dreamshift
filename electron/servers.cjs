// The desktop app's saved servers (Mac, Windows, Linux): one list in server.json (`servers`), the current one also as
// the top-level fields (url, mesh, cloud) that everything else reads. The list rules are web/servers.ts's, run with the
// same cases (web/servers.cases.json, servers.test.cjs); the rest is how server.json keeps them. Pure, no Electron.
const { clip } = require('./clip.cjs');

const DEFAULT_PORT = { 'https:': '443', 'http:': '80' };
/** The app's own service on this computer (Mac, Linux): its entry's id. */
const LOCAL_ID = 'local';
const LOCAL_URL = 'http://127.0.0.1:5270';


/** A server's key from its address: lowercase, no path, no default port; an address without a scheme is https. */
function serverKey(address) {
  let s = String(address ?? '').trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  const m = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)/i.exec(s);
  if (!m) return s.toLowerCase();
  const scheme = m[1].toLowerCase();
  let host = m[2].toLowerCase();
  const port = /:(\d+)$/.exec(host)?.[1];
  if (port && DEFAULT_PORT[scheme] === port) host = host.slice(0, -(port.length + 1));
  return `${scheme}//${host}`;
}

/** Adds a server at the end, or updates a known one in its place (an empty name keeps the old name). */
function upsertServer(list, add) {
  const i = list.findIndex((s) => s.id === add.id);
  if (i < 0) return [...list, add];
  const next = list.slice();
  next[i] = { ...list[i], ...add, name: add.name || list[i].name };
  return next;
}

/** Removes a server; when it was the current one, the next becomes current (or the one before, or none). */
function removeServer(list, current, id) {
  const idOf = (s) => (typeof s === 'string' ? s : s.id);
  const i = list.findIndex((s) => idOf(s) === id);
  if (i < 0) return { list, current };
  const next = list.filter((_, j) => j !== i);
  if (current !== id) return { list: next, current };
  const pick = next[i] ?? next[i - 1];
  return { list: next, current: pick ? idOf(pick) : null };
}

/** What the switcher shows: the name, the host when there is none, and the host after a name two servers share. */
function serverLabels(list) {
  const count = new Map();
  for (const s of list) if (s.name) count.set(s.name, (count.get(s.name) ?? 0) + 1);
  return list.map((s) => (!s.name ? s.host : (count.get(s.name) ?? 0) > 1 ? `${s.name} (${s.host})` : s.name));
}

const isLocalUrl = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && (u.port || '80') === '5270';
  } catch {
    return false;
  }
};

/** The id of a saved server: "net:<control host>" on the Dreamshift network, "local" for the app's own, else its key. */
function idOf({ url, mesh }) {
  if (mesh?.control) {
    try {
      return `net:${new URL(mesh.control).host.toLowerCase()}`;
    } catch {}
  }
  if (isLocalUrl(url)) return LOCAL_ID;
  return serverKey(url);
}

/** The host a person can tell a server by: the network's control host, the address's host, none for this computer. */
function hostOf(entry) {
  try {
    if (entry.mesh?.control) return new URL(entry.mesh.control).host;
    if (entry.id === LOCAL_ID) return '';
    return new URL(entry.url).host;
  } catch {
    return String(entry.url || '');
  }
}

/** The current server as an entry, from server.json's top-level fields (null without an address). */
function entryOfTop(json) {
  if (!json || typeof json.url !== 'string' || !json.url) return null;
  const e = { id: idOf(json), name: '', url: json.url };
  if (json.mesh) e.mesh = json.mesh;
  if (json.cloud) e.cloud = json.cloud;
  return e;
}

/** A saved entry as it may be trusted from the file: id, name, url and the optional mesh and cloud. */
function cleanEntry(e) {
  if (!e || typeof e !== 'object' || typeof e.url !== 'string' || !/^https?:\/\/[^/]+$/.test(e.url)) return null;
  const out = { id: idOf(e), name: typeof e.name === 'string' ? clip(e.name, 80) : '', url: e.url };
  if (e.mesh && typeof e.mesh === 'object') out.mesh = e.mesh;
  if (e.cloud && typeof e.cloud === 'object') out.cloud = e.cloud;
  return out;
}

/**
 * The saved list of a server.json: its `servers`, and the current server in it (a file from before the list, with one
 * server only, becomes a list of one: the migration). `local`: the app carries its own service, so "This computer" is
 * always in the list (first), to go back to.
 */
function listOf(json, { local = false } = {}) {
  let list = [];
  for (const raw of Array.isArray(json?.servers) ? json.servers : []) {
    const e = cleanEntry(raw);
    if (e && !list.some((s) => s.id === e.id)) list.push(e);
  }
  const top = entryOfTop(json);
  if (top) list = upsertServer(list, top);
  if (local && !list.some((s) => s.id === LOCAL_ID)) list = [{ id: LOCAL_ID, name: '', url: LOCAL_URL }, ...list];
  return list;
}

/** The id of the current server (the top-level fields), or null (no server set: this computer or the start page). */
function currentOf(json, { local = false } = {}) {
  const top = entryOfTop(json);
  if (top) return top.id;
  return local ? LOCAL_ID : null;
}

/**
 * server.json with `entry` as the current server: its fields on top (no fields of the one before stay) and the
 * list updated in place (or the entry added at the end).
 */
function withCurrent(json, entry, opts = {}) {
  const list = upsertServer(listOf(json, opts), { ...entry, id: idOf(entry) });
  const saved = list.find((s) => s.id === idOf(entry));
  const out = { url: saved.url };
  if (saved.mesh) out.mesh = saved.mesh;
  if (saved.cloud) out.cloud = saved.cloud;
  out.servers = list;
  return out;
}

/** server.json switched to the saved server `id` (null when there is no such entry). */
function switchTo(json, id, opts = {}) {
  const entry = listOf(json, opts).find((s) => s.id === id);
  return entry ? withCurrent(json, entry, opts) : null;
}

/**
 * server.json without the saved server `id`, with the rule of removeServer: the current one removed, the next becomes
 * current (or the one before); the last one removed, no server is set (the start page). `switched`: the current one
 * changed (the app starts again on it).
 */
function without(json, id, opts = {}) {
  const list = listOf(json, opts);
  const cur = currentOf(json, opts);
  const r = removeServer(list, cur, id);
  if (r.list.length === list.length) return { json, switched: false };
  if (r.current === cur) return { json: { ...json, servers: r.list }, switched: false };
  // The current one went: none of its fields stay on top (listOf would bring it back into the list).
  if (!r.current) return { json: { servers: r.list }, switched: true };
  return { json: switchTo({ servers: r.list }, r.current, opts) ?? { servers: r.list }, switched: true };
}

/** The list as the page and the menu show it: {id, name, host, current}, names by serverLabels. */
function view(json, { local = false, localName = 'This computer' } = {}) {
  const list = listOf(json, { local });
  const cur = currentOf(json, { local });
  const shown = list.map((s) => ({ id: s.id, name: s.name || (s.id === LOCAL_ID ? localName : ''), host: hostOf(s) }));
  const labels = serverLabels(shown);
  return { list: shown.map((s, i) => ({ id: s.id, name: labels[i], host: s.host, current: s.id === cur })), current: cur };
}

/** A name for the current server (the server's own, GET /api/setup's hub): kept in its entry. */
function named(json, name, opts = {}) {
  const top = entryOfTop(json);
  const clean = clip(String(name || '').trim(), 80);
  if (!top || !clean) return json;
  const list = listOf(json, opts);
  if (list.find((s) => s.id === top.id)?.name === clean) return json;
  return { ...json, servers: upsertServer(list, { ...list.find((s) => s.id === top.id), name: clean }) };
}

module.exports = { LOCAL_ID, LOCAL_URL, serverKey, upsertServer, removeServer, serverLabels, idOf, hostOf, listOf, currentOf, withCurrent, switchTo, without, view, named };
