// The one piece of code that reads and writes the person's 1Password vaults through the official 1Password SDK
// (@1password/sdk), on the Mac (Node, server/vaultsdk.ts) and on the iPhone (the same file runs in a WKWebView,
// ios/Dreamshift/OnePassword.swift, bundled by ios/ci_scripts/onepassword-sdk.sh). Plain JavaScript without imports:
// the caller hands in the SDK module and a client made with a service-account token.
//
//   vaults(client)                       the vaults a token reads (id, title), for a setup on the device
//   overview(client, vaultId)            the items without secrets: logins (title, hosts) and cards (title, last 4)
//   listing(client, vaultId, known)      the list the server gets (logins with usernames, cards), reading only new or
//                                        changed items again (`known`: what the device kept from the last time)
//   read(client, vaultId, itemId)        one item with its secrets: a login {username, password, otp} or a card
//   change(sdk, client, ids, change, s)  create / edit / delete / move one item (docs/logins.md "Changes")
//
// The shapes match server/onepass.ts (ItemMeta, ItemSecrets, CardMeta, CardSecrets) and server/itemlogins.ts
// (ItemChange). Tests: server/vaultops.test.ts.
(function (root) {
  'use strict';
  const hostOf = (href) => {
    if (typeof href !== 'string' || !href.trim()) return null;
    const s = /^[a-z][a-z0-9+.-]*:\/\//i.test(href.trim()) ? href.trim() : `https://${href.trim()}`;
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      const h = u.hostname.toLowerCase().replace(/\.$/, '');
      return /^[a-z0-9.-]{1,253}$/.test(h) && h.includes('.') ? h : null;
    } catch {
      return null;
    }
  };
  const hostsOf = (websites) => [...new Set((websites || []).map((w) => hostOf(w && w.url)).filter(Boolean))].slice(0, 10);
  const val = (f) => (f && typeof f.value === 'string' && f.value.trim() ? f.value : undefined);
  const label = (f) => `${f.id || ''} ${f.title || ''}`;

  /** The vault this token reads: a service account of Dreamshift sees exactly one vault. */
  async function vaultOf(client, name) {
    const all = await client.vaults.list();
    const v = name ? all.find((x) => x.title === name) || (all.length === 1 ? all[0] : null) : all[0];
    if (!v) throw new Error(`1Password: this token reads no vault named "${name}".`);
    return { id: v.id, title: v.title };
  }

  function loginOf(item) {
    const fields = item.fields || [];
    const username = val(fields.find((f) => f.id === 'username')) || val(fields.find((f) => /^(username|user|email|e-mail|login)$/i.test(f.title || '')));
    const password = val(fields.find((f) => f.id === 'password')) || val(fields.find((f) => f.fieldType === 'Concealed' && /password/i.test(f.title || '')));
    const otp = val(fields.find((f) => f.fieldType === 'Totp'));
    const meta = { id: item.id, title: String(item.title || '').slice(0, 120) || item.id, hosts: hostsOf(item.websites) };
    if (username && username.length < 200) meta.user = username;
    // Nothing to type (a passkey-only or "Sign in with …" entry): the list says so, so nobody is asked to approve it.
    if (!username && !password && !otp) meta.fill = false;
    const secrets = {};
    if (username) secrets.username = username;
    if (password) secrets.password = password;
    if (otp) secrets.otp = otp;
    return { kind: 'login', meta, secrets };
  }

  function expiryOf(v) {
    const s = String(v || '').trim();
    // YYYYMM (the SDK's month-year value), YYYY/MM, YYYY-MM, YYYY-MM-DD (a date field: the card runs to that month).
    let m = /^(\d{4})(\d{2})$/.exec(s) || /^(\d{4})\s*[/.-]\s*(\d{1,2})(?:\s*[/.-]\s*\d{1,2})?$/.exec(s);
    if (m) return Number(m[2]) >= 1 && Number(m[2]) <= 12 ? { month: m[2].padStart(2, '0'), year: m[1] } : null;
    // MM/YY, MM/YYYY, MM.YY, MM-YYYY, "10 / 31"; a date as DD.MM.YYYY.
    m = /^(?:\d{1,2}\.)?(\d{1,2})\s*[/.-]\s*(\d{2}|\d{4})$/.exec(s);
    if (!m || Number(m[1]) < 1 || Number(m[1]) > 12) return null;
    return { month: m[1].padStart(2, '0'), year: m[2].length === 2 ? `20${m[2]}` : m[2] };
  }
  /** A card's expiry by its label, in English and German (1Password's own "expiry date"/"Ablaufdatum", or a field
   *  a person added: "valid until", "gültig bis", "verfällt"); never "valid from"/"gültig ab". */
  const EXP_LABEL = /\b(exp|expiry|expir\w*|valid\s*(until|thru|through|to)|good\s*thru|ablauf\w*|gültig\s*bis|gültigkeit\w*|verfall\w*|verfällt)\b/iu;
  const FROM_LABEL = /valid\s*from|gültig\s*ab/i;
  /** The card reader's version: bump it with every change of cardOf, so the lists read every card again. */
  const CARD_READER = 3;
  // Logins: 2 marks items with nothing to type (meta.fill = false); lists from before are read once more.
  const LOGIN_READER = 2;
  /** The expiry of a card's fields ({id, title, fieldType, value}, the SDK's shape): by its label first, as a card has
   *  more month-year fields ("valid from") and their order differs between the CLI and the SDK; a month-year, date or
   *  text field a person added counts too when its value reads as a month. Then any other filled month-year field that
   *  is not "valid from" (an unnamed date could be an issue date). */
  function expiryOfFields(fields) {
    const filled = (fields || []).filter((f) => val(f) && !FROM_LABEL.test(label(f)));
    return (
      filled.filter((f) => EXP_LABEL.test(label(f))).map((f) => expiryOf(val(f))).find(Boolean) ||
      filled.filter((f) => f.fieldType === 'MonthYear').map((f) => expiryOf(val(f))).find(Boolean) ||
      null
    );
  }

  /** Why no expiry was found, without secrets: the fields that could hold one, each with its label, type and the
   *  value's shape only (digits as 9, letters as x: "Ablaufdatum (MonthYear): 999999"). Shown by card_list, so a new
   *  shape can be added to the reader. */
  function expiryHint(fields) {
    const mask = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 16).replace(/\d/g, '9').replace(/\p{L}/gu, 'x') : 'empty');
    const maybe = fields.filter((f) => f.fieldType === 'MonthYear' || f.fieldType === 'Date' || EXP_LABEL.test(label(f)) || FROM_LABEL.test(label(f)) || /dat(e|um)|bis|until|valid|gültig/i.test(label(f)));
    return maybe
      .slice(0, 5)
      .map((f) => `${String(f.title || f.id || '?').slice(0, 30).replace(/\d/g, '9')} (${String(f.fieldType || '?').slice(0, 16)}): ${mask(f.value)}`)
      .join('; ')
      .slice(0, 200);
  }

  function cardOf(item) {
    const fields = item.fields || [];
    const find = (type, re) => fields.find((f) => f.fieldType === type) || fields.find((f) => re.test(label(f)));
    const number = (val(find('CreditCardNumber', /\b(ccnum|card ?number|number)\b/i)) || '').replace(/[\s-]/g, '');
    if (!/^\d{12,19}$/.test(number)) return null;
    const exp = expiryOfFields(fields);
    const cvc = (val(fields.find((f) => /\b(cvv|cvc|ccv|csc|verification|security code)\b/i.test(label(f)))) || '').replace(/\s/g, '');
    const name = val(fields.find((f) => /\b(cardholder|name on card|holder)\b/i.test(label(f))));
    const addrField = fields.find((f) => f.fieldType === 'Address' && f.details && f.details.content);
    const addr = addrField ? addrField.details.content : {};
    const plain = (re) => val(fields.find((f) => f.fieldType !== 'Address' && re.test(f.title || '')));
    const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined);
    const zip = pick(addr.zip) || plain(/\b(zip|postal|post ?code|plz)\b/i);
    const address = pick(addr.street) || plain(/\b(street|address|billing address|stra(ss|ß)e)\b/i);
    const city = pick(addr.city) || plain(/\b(city|town|ort|stadt)\b/i);
    const country = pick(addr.country) || plain(/\b(country|land)\b/i);
    const meta = { id: item.id, title: String(item.title || '').slice(0, 120) || item.id, last4: number.slice(-4) };
    if (exp) meta.exp = `${exp.month}/${exp.year}`;
    else {
      const hint = expiryHint(fields);
      if (hint) meta.expHint = hint;
    }
    const secrets = { number };
    if (name) secrets.name = name.slice(0, 120);
    if (exp) Object.assign(secrets, { expMonth: exp.month, expYear: exp.year });
    if (/^\d{3,4}$/.test(cvc)) secrets.cvc = cvc;
    if (zip) secrets.zip = zip;
    if (address) secrets.address = address;
    if (city) secrets.city = city;
    if (country) secrets.country = country;
    // When the item was last changed in 1Password (not secret): a fill that lacks a value says it, so an edit that
    // went to another copy of the card (or is not synced yet) shows.
    const changed = item.updatedAt ? new Date(item.updatedAt) : null;
    if (changed && !isNaN(changed.getTime())) secrets.changedAt = changed.toISOString();
    return { kind: 'card', meta, secrets };
  }

  /** 1Password's SDK (0.5.0 and 0.6.0) gives the built-in expiry of some cards as fieldType "Unsupported" with no
   *  value, although 1Password shows it; the same field reads through a secret reference (op://vault/item/field,
   *  "MM/YYYY"). Only asked for such a field of a card without a found expiry: one request, no change to the item. */
  async function resolveExpiry(client, vaultId, item) {
    if (!client || !client.secrets || typeof client.secrets.resolve !== 'function' || !/^[a-z0-9]{10,40}$/i.test(String(item.id || ''))) return null;
    const unread = (item.fields || []).filter((f) => f.fieldType === 'Unsupported' && !val(f) && !FROM_LABEL.test(label(f)) && (f.id === 'expiry' || EXP_LABEL.test(label(f))) && /^[A-Za-z0-9_-]{1,64}$/.test(f.id || ''));
    for (const f of unread.slice(0, 2)) {
      try {
        const exp = expiryOf(await client.secrets.resolve(`op://${vaultId}/${item.id}/${f.id}`));
        if (exp) return exp;
      } catch {
        // not readable this way either: the hint stays
      }
    }
    return null;
  }

  /** cardOf, and the expiry through a secret reference when the SDK gave the field without its value. */
  async function cardRead(client, vaultId, item) {
    const card = cardOf(item);
    if (!card || card.meta.exp) return card;
    const exp = await resolveExpiry(client, vaultId, item);
    if (!exp) return card;
    card.meta.exp = `${exp.month}/${exp.year}`;
    delete card.meta.expHint;
    Object.assign(card.secrets, { expMonth: exp.month, expYear: exp.year });
    return card;
  }

  /** The vault's logins (with hosts) and cards, no secrets. `version` tells a changed item (its updatedAt). Usernames
   *  need each item read once; `users` (optional) are the ones known from before, by id and version. */
  async function overview(client, vaultId) {
    const list = await client.items.list(vaultId);
    return list
      .filter((o) => o.category === 'Login' || o.category === 'CreditCard')
      .map((o) => ({ id: o.id, title: String(o.title || '').slice(0, 120) || o.id, kind: o.category === 'Login' ? 'login' : 'card', hosts: hostsOf(o.websites), version: new Date(o.updatedAt).getTime() || 0 }));
  }

  /** The vaults this token reads (a setup on the iPhone or the Mac shows them to pick from). */
  async function vaults(client) {
    return (await client.vaults.list()).map((v) => ({ id: v.id, title: String(v.title || '') }));
  }

  /** The vault's list for the server (no secrets): logins {id, title, hosts, user} and cards {id, title, last4, exp}.
   *  `known`: id → {version, meta, kind} from the last time (kept on the device); only new or changed items are read
   *  (usernames and a card's last 4 need the item), in batches. A read that fails (a rate limit) leaves those items
   *  with what the list says and returns `failed`; they are read next time. Returns {index, cards, known, failed}. */
  async function listing(client, vaultId, known) {
    known = known || {};
    const list = await overview(client, vaultId);
    const now = {};
    const changed = [];
    for (const o of list) {
      const had = known[o.id];
      // An item is read again after its reader changed (CARD_READER, LOGIN_READER), even when the item did not change.
      if (had && had.version === o.version && had.reader === (had.kind === 'card' ? CARD_READER : LOGIN_READER)) now[o.id] = had;
      else changed.push(o.id);
    }
    let failed = '';
    try {
      for (const r of await readMany(client, vaultId, changed)) {
        const o = list.find((x) => x.id === r.meta.id);
        if (o) now[o.id] = { version: o.version, meta: r.meta, kind: r.kind, reader: r.kind === 'card' ? CARD_READER : LOGIN_READER };
      }
    } catch (e) {
      failed = String((e && e.message) || e).slice(0, 300);
    }
    const index = [];
    const cards = [];
    for (const o of list) {
      const k = now[o.id];
      if (o.kind === 'login') index.push(k ? k.meta : { id: o.id, title: o.title, hosts: o.hosts });
      else if (k) cards.push(k.meta);
    }
    return { index, cards, known: now, failed, changed: changed.length };
  }

  /** One item with its secrets: {kind: 'login', meta, secrets} or {kind: 'card', meta, secrets}; null for other kinds. */
  async function read(client, vaultId, itemId) {
    if (!/^[a-z0-9]{10,40}$/i.test(itemId)) throw new Error('Bad item id.');
    const item = await client.items.get(vaultId, itemId);
    if (item.category === 'Login') return loginOf(item);
    if (item.category === 'CreditCard') return cardRead(client, vaultId, item);
    return null;
  }

  /** Several items at once (one request): the sync's way to learn usernames. */
  async function readMany(client, vaultId, ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const r = await client.items.getAll(vaultId, ids.slice(i, i + 50));
      for (const x of r.individualResponses || []) if (x.content) out.push(x.content.category === 'Login' ? loginOf(x.content) : x.content.category === 'CreditCard' ? await cardRead(client, vaultId, x.content) : null);
    }
    return out.filter(Boolean);
  }

  /** Makes one change. `vaults`: slug → {client, vaultId} (each token reads one vault; a move needs both). `secrets`:
   *  the values the change only names by hash (a given password, a one-time-code secret). Returns {ok, item?, error?}. */
  async function change(sdk, vaults, c, secrets) {
    secrets = secrets || {};
    const from = vaults[c.vault];
    if (!from) return { ok: false, error: `No 1Password vault for ${c.vault} here.` };
    const client = from.client;
    const vaultId = from.vaultId;
    try {
      if (c.op === 'delete') {
        if (c.archive) await client.items.archive(vaultId, c.item);
        else await client.items.delete(vaultId, c.item);
        return { ok: true, item: c.item };
      }
      if (c.op === 'move') {
        const to = vaults[c.to];
        if (!to) return { ok: false, error: `No 1Password vault for ${c.to} here.` };
        const item = await client.items.get(vaultId, c.item);
        // A move is a copy in the other vault (with that vault's own client), then the old one is archived, not deleted:
        // the copy has no attached files and no password history, so the original stays in 1Password's Archive.
        // Passkeys are not part of what the SDK reads, so an item with a passkey is moved in the 1Password app, not here.
        const made = await to.client.items.create({ category: item.category, vaultId: to.vaultId, title: item.title, fields: item.fields, sections: item.sections, notes: item.notes, tags: item.tags, websites: item.websites });
        await client.items.archive(vaultId, c.item);
        return { ok: true, item: made.id };
      }
      const f = c.fields || {};
      const password = f.generate ? sdk.Secrets.generatePassword({ type: 'Random', parameters: { includeDigits: true, includeSymbols: true, length: 28 } }).password : secrets.password;
      const set = (fields, id, title, type, value) => {
        const had = fields.find((x) => x.id === id);
        if (had) had.value = value;
        else fields.push({ id, title, fieldType: type, value });
      };
      if (c.op === 'create') {
        const fields = [];
        if (f.username !== undefined) set(fields, 'username', 'username', 'Text', f.username);
        if (password) set(fields, 'password', 'password', 'Concealed', password);
        if (secrets.otp) set(fields, 'onetimepassword', 'one-time password', 'Totp', secrets.otp);
        const made = await client.items.create({ category: 'Login', vaultId, title: f.title || f.url || 'Login', fields, notes: f.notes || '', websites: f.url ? [{ url: f.url, label: 'website', autofillBehavior: 'AnywhereOnWebsite' }] : [] });
        return { ok: true, item: made.id };
      }
      if (c.op === 'edit') {
        const item = await client.items.get(vaultId, c.item);
        if (f.title !== undefined) item.title = f.title;
        if (f.url !== undefined) item.websites = f.url ? [{ url: f.url, label: 'website', autofillBehavior: 'AnywhereOnWebsite' }] : [];
        if (f.username !== undefined) set(item.fields, 'username', 'username', 'Text', f.username);
        if (password) set(item.fields, 'password', 'password', 'Concealed', password);
        if (secrets.otp) {
          const t = item.fields.find((x) => x.fieldType === 'Totp');
          if (t) t.value = secrets.otp;
          else set(item.fields, 'onetimepassword', 'one-time password', 'Totp', secrets.otp);
        }
        if (f.notes !== undefined) item.notes = f.notes;
        const put = await client.items.put(item);
        return { ok: true, item: put.id };
      }
      return { ok: false, error: `Unknown change ${c.op}.` };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
    }
  }

  const api = { LOGIN_READER, hostOf, vaultOf, vaults, overview, listing, read, readMany, change, loginOf, cardOf, cardRead, expiryOfFields };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VaultOps = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
