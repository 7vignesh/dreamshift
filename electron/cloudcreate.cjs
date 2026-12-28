// "Create my server" (docs/deploy.md, "Create it from the desktop app"): the desktop app creates a cloud machine with the
// person's own API token and Dreamshift's first-boot script inside, then hands over to the setup watcher (setupwatch.cjs).
// This file is the pure part: one adapter per provider (request builders and response parsers on an injected
// `http(method, path, body)`), price formatting, the default picks and the plain-word errors. No Electron, no network of
// its own: main.cjs passes the real http (makeHttp), the tests a fake one (cloudcreate.test.cjs).
//
// The provider token never leaves the desktop app's main process: it goes only into the Authorization header of the
// provider's own API (makeHttp), never into a log, a file, an error text, the page or any Dreamshift server or relay.
//
// API references (checked 2026-12):
//   Hetzner Cloud   https://docs.hetzner.cloud/reference/cloud (OpenAPI: https://docs.hetzner.cloud/cloud.spec.json)
//   DigitalOcean    https://docs.digitalocean.com/reference/api/ (OpenAPI: DigitalOcean-public.v2.yaml)
//   Vultr           https://www.vultr.com/api/ (v2; the public /v2/regions, /v2/plans, /v2/os answer without a key)
//   Akamai (Linode) https://techdocs.akamai.com/linode-api/reference/post-linode-instance
//   Hostinger       https://developers.hostinger.com/ (OpenAPI: https://developers.hostinger.com/openapi/openapi.json)
// Scaleway is left out on purpose: creating a server needs a project id (or the access key) besides the secret key, and
// three more calls (user data, power on); see the PR text.
'use strict';

const crypto = require('node:crypto');
const { clip } = require('./clip.cjs');

/** The server's name at the provider (Hetzner adds -2, -3 when the project has one already). */
const NAME = 'dreamshift';

// ---------- one server per Create: the request id ----------
//
// None of these providers takes an idempotency key or client token on its create call (checked 2026-12: Hetzner,
// DigitalOcean, Vultr, Akamai and Hostinger document none). So every Create gets a request id (createflow.cjs keeps it
// on disk until the server exists), the new server carries it (a Hetzner label, a DigitalOcean/Vultr/Akamai tag, the
// name of Hostinger's post-install script), and a retry after a create call that may have reached the provider looks
// for that server first (`find`) and takes it instead of making a second, billable one.

/** A new request id: 16 hex characters (fits every provider's label and tag rules). */
const newRequestId = (random = (n) => crypto.randomBytes(n)) => random(8).toString('hex');
/** The tag (DigitalOcean, Vultr, Akamai) or label value (Hetzner) that marks the server of one request. */
const requestTag = (id) => `taskdesk-req-${id}`;
const validRequestId = (id) => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id);
const hasTag = (tags, id) => Array.isArray(tags) && tags.map(String).includes(requestTag(id));

/** An error after which the create call may still have reached the provider (no answer, a timeout, a 5xx). */
function mayHaveMade(err) {
  if (!(err instanceof ProviderError)) return true;
  if (err.kind === 'network') return true;
  return !err.status || err.status >= 500 || err.status === 408 || err.status === 429;
}

// ---------- sizes: what Dreamshift needs ----------

/** The three sizes the page offers; `rec` is the default (docs/deploy.md: 4 vCPU / 8 GB, 2 / 4 the least). */
const TIERS = [
  { id: 'small', vcpus: 2, memGb: 4, label: '2 vCPU · 4 GB', note: 'Cheaper, slower' },
  { id: 'rec', vcpus: 4, memGb: 8, label: '4 vCPU · 8 GB', note: 'Recommended' },
  { id: 'team', vcpus: 8, memGb: 16, label: '8 vCPU · 16 GB', note: 'For a team' },
];

/** A size's monthly price in a region (a region's own price first), or null when it is not sold there. */
function priceIn(size, region) {
  if (size.regions && !size.regions.includes(region)) return null;
  const p = size.prices && size.prices[region] != null ? size.prices[region] : size.price;
  return typeof p === 'number' && Number.isFinite(p) ? p : null;
}

/** The cheapest size of a tier in a region: exactly its vCPU and memory first, else the cheapest with at least that. */
function pickSize(sizes, region, tier) {
  const t = typeof tier === 'string' ? TIERS.find((x) => x.id === tier) : tier;
  if (!t) return null;
  const sold = sizes.filter((s) => priceIn(s, region) != null);
  const cheapest = (list) => list.sort((a, b) => priceIn(a, region) - priceIn(b, region) || a.id.localeCompare(b.id))[0] || null;
  return cheapest(sold.filter((s) => s.vcpus === t.vcpus && s.memGb === t.memGb)) || cheapest(sold.filter((s) => s.vcpus >= t.vcpus && s.memGb >= t.memGb && s.vcpus <= t.vcpus * 2));
}

/** A size's lowest monthly price anywhere it is listed (a region where it is sold out now too), or null. */
function lowestPrice(size) {
  const all = [...Object.values(size.prices || {}), size.price].filter((p) => typeof p === 'number' && Number.isFinite(p));
  return all.length ? Math.min(...all) : null;
}

/** The size a tier gets where it is cheapest (the same rule as pickSize, over every region): Hetzner's CX33 for `rec`. */
function usualSize(sizes, tier) {
  const t = typeof tier === 'string' ? TIERS.find((x) => x.id === tier) : tier;
  if (!t) return null;
  const listed = sizes.filter((s) => lowestPrice(s) != null);
  const cheapest = (list) => list.sort((a, b) => lowestPrice(a) - lowestPrice(b) || a.id.localeCompare(b.id))[0] || null;
  return cheapest(listed.filter((s) => s.vcpus === t.vcpus && s.memGb === t.memGb)) || cheapest(listed.filter((s) => s.vcpus >= t.vcpus && s.memGb >= t.memGb && s.vcpus <= t.vcpus * 2));
}

/** The tiers with their size and price in a region (a tier with no size there has size null). `instead`: the tier's
 *  usual size when this region does not sell it, so a dearer one stands in (Hetzner's CPX32 for a CX33 that is not
 *  offered or sold out there); the page says why the price is higher. */
function tiersIn(sizes, region) {
  return TIERS.map((t) => {
    const size = pickSize(sizes, region, t);
    const price = size ? priceIn(size, region) : null;
    const usual = size ? usualSize(sizes, t) : null;
    const instead = usual && usual.id !== size.id && priceIn(usual, region) == null && price > lowestPrice(usual) ? { id: usual.id, label: usual.label } : null;
    return { ...t, size: size ? { id: size.id, label: size.label, vcpus: size.vcpus, memGb: size.memGb, diskGb: size.diskGb } : null, price, instead };
  });
}

/** "$48.00", "€8.49": the provider's monthly price, two decimals, in its currency. */
function formatPrice(amount, currency = 'USD') {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '';
  const sign = { USD: '$', EUR: '€', GBP: '£' }[currency];
  const n = (Math.round(amount * 100) / 100).toFixed(2);
  return sign ? `${sign}${n}` : `${n} ${currency}`;
}

// ---------- the nearest region, from this computer's time zone (no lookup on the internet) ----------

const TZ_COUNTRY = {
  'Europe/Berlin': 'de', 'Europe/Vienna': 'at', 'Europe/Zurich': 'ch', 'Europe/Amsterdam': 'nl', 'Europe/Brussels': 'be',
  'Europe/Paris': 'fr', 'Europe/London': 'gb', 'Europe/Dublin': 'ie', 'Europe/Madrid': 'es', 'Europe/Lisbon': 'pt',
  'Europe/Rome': 'it', 'Europe/Stockholm': 'se', 'Europe/Oslo': 'no', 'Europe/Copenhagen': 'dk', 'Europe/Helsinki': 'fi',
  'Europe/Warsaw': 'pl', 'Europe/Prague': 'cz', 'Europe/Budapest': 'hu', 'Europe/Athens': 'gr', 'Europe/Bucharest': 'ro',
  'Europe/Vilnius': 'lt', 'Europe/Riga': 'lv', 'Europe/Tallinn': 'ee', 'Europe/Kyiv': 'ua', 'Europe/Istanbul': 'tr',
  'America/New_York': 'us', 'America/Chicago': 'us', 'America/Denver': 'us', 'America/Los_Angeles': 'us',
  'America/Phoenix': 'us', 'America/Toronto': 'ca', 'America/Vancouver': 'ca', 'America/Mexico_City': 'mx',
  'America/Sao_Paulo': 'br', 'America/Santiago': 'cl', 'America/Bogota': 'co', 'America/Argentina/Buenos_Aires': 'ar',
  'Asia/Singapore': 'sg', 'Asia/Tokyo': 'jp', 'Asia/Seoul': 'kr', 'Asia/Kolkata': 'in', 'Asia/Calcutta': 'in',
  'Asia/Jakarta': 'id', 'Asia/Hong_Kong': 'hk', 'Asia/Dubai': 'ae', 'Asia/Tel_Aviv': 'il', 'Asia/Jerusalem': 'il',
  'Australia/Sydney': 'au', 'Australia/Melbourne': 'au', 'Australia/Perth': 'au', 'Pacific/Auckland': 'nz',
  'Africa/Johannesburg': 'za',
};
/** Where a region is, for the countries the providers have regions in. */
const COUNTRY = {
  de: ['eu', 50.1, 8.7], at: ['eu', 48.2, 16.4], ch: ['eu', 47.4, 8.5], nl: ['eu', 52.4, 4.9], be: ['eu', 50.8, 4.4],
  fr: ['eu', 48.9, 2.4], gb: ['eu', 51.5, -0.1], ie: ['eu', 53.3, -6.3], es: ['eu', 40.4, -3.7], pt: ['eu', 38.7, -9.1],
  it: ['eu', 45.5, 9.2], se: ['eu', 59.3, 18.1], no: ['eu', 59.9, 10.8], dk: ['eu', 55.7, 12.6], fi: ['eu', 60.2, 24.9],
  pl: ['eu', 52.2, 21.0], cz: ['eu', 50.1, 14.4], hu: ['eu', 47.5, 19.0], gr: ['eu', 38.0, 23.7], ro: ['eu', 44.4, 26.1],
  lt: ['eu', 54.7, 25.3], lv: ['eu', 56.9, 24.1], ee: ['eu', 59.4, 24.8], ua: ['eu', 50.5, 30.5], tr: ['eu', 41.0, 29.0],
  us: ['na', 39.0, -95.0], ca: ['na', 43.7, -79.4], mx: ['na', 19.4, -99.1], br: ['sa', -23.5, -46.6],
  cl: ['sa', -33.4, -70.6], co: ['sa', 4.7, -74.1], ar: ['sa', -34.6, -58.4], sg: ['as', 1.35, 103.8],
  jp: ['as', 35.7, 139.7], kr: ['as', 37.6, 127.0], in: ['as', 19.1, 72.9], id: ['as', -6.2, 106.8],
  hk: ['as', 22.3, 114.2], ae: ['as', 25.2, 55.3], il: ['as', 32.1, 34.8], au: ['oc', -33.9, 151.2],
  nz: ['oc', -36.8, 174.8], za: ['af', -26.2, 28.0], my: ['as', 3.1, 101.7], lk: ['as', 6.9, 79.9],
};
const TZ_AREA = { Europe: ['eu', 50, 10], America: ['na', 39, -95], Asia: ['as', 20, 100], Australia: ['oc', -33, 151], Pacific: ['oc', -36, 174], Africa: ['af', 0, 20] };

// South America's zones by their city, as either name of a zone gives it (America/Argentina/Salta, America/Cordoba).
const SOUTH_AMERICA = new Set(['Argentina', 'Buenos_Aires', 'Catamarca', 'Cordoba', 'Jujuy', 'Mendoza', 'Sao_Paulo', 'Araguaina', 'Bahia', 'Belem', 'Boa_Vista', 'Campo_Grande', 'Cuiaba', 'Eirunepe', 'Fortaleza', 'Maceio', 'Manaus', 'Noronha', 'Porto_Velho', 'Recife', 'Rio_Branco', 'Santarem', 'Santiago', 'Punta_Arenas', 'Coyhaique', 'Bogota', 'Lima', 'Caracas', 'Montevideo', 'La_Paz', 'Asuncion', 'Guayaquil', 'Guyana', 'Paramaribo', 'Cayenne']);

/**
 * The name Intl gives a time zone. The desktop app reads this computer's zone through Intl, which names many zones by
 * an older IANA name: Europe/Kiev for Europe/Kyiv, America/Buenos_Aires for America/Argentina/Buenos_Aires.
 */
function zoneName(tz) {
  try {
    return new Intl.DateTimeFormat('en', { timeZone: String(tz) }).resolvedOptions().timeZone;
  } catch {
    return String(tz);
  }
}

let byZoneName = null;
/** The country of a time zone in TZ_COUNTRY, by either of its names. */
function countryOf(tz) {
  byZoneName ??= Object.fromEntries(Object.entries(TZ_COUNTRY).map(([z, c]) => [zoneName(z), c]));
  return TZ_COUNTRY[tz] || byZoneName[zoneName(tz)] || null;
}

/** [continent, lat, lon] of a time zone, from its country, else its area; null when unknown. */
function whereOf(tz) {
  const c = countryOf(tz);
  if (c && COUNTRY[c]) return COUNTRY[c];
  const [area, city] = String(tz).split('/');
  if (area === 'America' && SOUTH_AMERICA.has(city)) return ['sa', -20, -55];
  return TZ_AREA[area] || null;
}

/**
 * The default region: the region with sizes for the recommended tier nearest to this computer's time zone (same
 * country, else the shortest distance), else the provider's first. `regions` are {id, country} as the adapters give.
 */
function pickRegion(regions, sizes, tz) {
  const ok = regions.filter((r) => pickSize(sizes, r.id, 'rec') || pickSize(sizes, r.id, 'small'));
  if (!ok.length) return regions[0]?.id || null;
  const here = whereOf(tz);
  if (!here) return ok[0].id;
  const tzCountry = countryOf(tz);
  const same = ok.find((r) => r.country && r.country === tzCountry);
  if (same) return same.id;
  const dist = (r) => {
    const w = COUNTRY[r.country];
    if (!w) return Infinity;
    return (w[1] - here[1]) ** 2 + ((w[2] - here[2]) * Math.cos((here[1] * Math.PI) / 180)) ** 2;
  };
  return [...ok].sort((a, b) => dist(a) - dist(b))[0].id;
}

// ---------- SSH key ----------

/** A public key line (`ssh-ed25519 AAAA… comment`): {type, publicKey, md5 fingerprint aa:bb:…, comment}, or null. */
function parsePublicKey(line) {
  const m = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))\s+([A-Za-z0-9+/]+={0,3})(?:\s+(.*))?$/.exec(String(line || '').trim());
  if (!m) return null;
  const raw = Buffer.from(m[2], 'base64');
  if (raw.length < 32) return null;
  const md5 = crypto.createHash('md5').update(raw).digest('hex').replace(/(..)(?!$)/g, '$1:');
  return { type: m[1], publicKey: `${m[1]} ${m[2]}`, md5, comment: (m[3] || '').trim() };
}

/** The first usable key of ~/.ssh/*.pub (`files`: [{name, text}]), ed25519 first. */
function pickPublicKey(files) {
  const keys = (files || []).map((f) => ({ file: f.name, key: parsePublicKey(f.text) })).filter((k) => k.key);
  keys.sort((a, b) => (b.key.type === 'ssh-ed25519') - (a.key.type === 'ssh-ed25519') || a.file.localeCompare(b.file));
  return keys[0] ? { file: keys[0].file, ...keys[0].key } : null;
}

// ---------- plain-word errors ----------

/** A text with {placeholders} filled in. Texts the page shows go out as key + values too (`key`, `vars`), so the phone
 *  apps and the desktop app can translate the key (`tr(key, vars)`) instead of a sentence with a name inside. */
function fill(key, vars = {}) {
  return String(key).replace(/\{(\w+)\}/g, (all, k) => (vars[k] == null ? all : String(vars[k])));
}

class ProviderError extends Error {
  /** `message` is the English text, a key with {placeholders} that `vars` fills; `key`/`vars` keep both for the page. */
  constructor(kind, message, status = 0, vars = {}) {
    super(fill(message, vars));
    this.kind = kind;
    this.status = status;
    this.key = String(message);
    this.vars = vars;
  }
}

/** The provider's own message from an error answer (each API has its own shape). */
function messageOf(body) {
  if (!body || typeof body !== 'object') return '';
  if (body.error && typeof body.error === 'object') return String(body.error.message || body.error.code || '');
  if (Array.isArray(body.errors)) return body.errors.map((e) => e?.reason || '').filter(Boolean).join(' ');
  if (body.errors && typeof body.errors === 'object') return Object.values(body.errors).flat().join(' ');
  return String(body.message || body.error || '');
}
const codeOf = (body) => (body && body.error && typeof body.error === 'object' ? String(body.error.code || '') : '');

/** A provider's facts as one device sees them: a phone (the phone apps' engine, electron/phonesetup.cjs) reads its
 *  `phone` words where a provider has them (Vultr's IP rule: a phone's address changes with its network). */
function factsOf(provider, device = 'computer') {
  const p = PROVIDERS[provider];
  return p && device === 'phone' && p.phone ? { ...p, ...p.phone } : p;
}

/** An error answer as {kind, text} in plain words: token, scope, ips, quota, stock, payment, rate, or other. */
function plainError(provider, status, body, device = 'computer') {
  const p = factsOf(provider, device) || { name: 'The provider', tokenUrl: '' };
  const msg = clip(messageOf(body).replace(/\s+/g, ' ').trim(), 240);
  const code = codeOf(body);
  const said = msg ? ' {provider} said: “{message}”' : '';
  const t = `${msg} ${code}`.toLowerCase();
  let kind = 'other';
  if (status === 401) kind = 'token';
  else if (/payment|billing|credit card|add a card|verify your (account|email)|not (yet )?activated|account must be activated|unpaid|balance/.test(t)) kind = 'payment';
  else if (status === 429 || /rate.?limit|too many requests/.test(t)) kind = 'rate';
  // Hetzner counts IPv4 addresses on their own (primary IPs): its limit is not one of servers or CPUs.
  else if (/primary[ _-]?ips?(?![a-z]).*limit|limit.*primary[ _-]?ips?(?![a-z])/.test(t)) kind = 'ips';
  else if (/resource_limit_exceeded|limit_exceeded|limit reached|limit exceeded|quota|droplet limit|exceed(s|ed)? .*limit|maximum number/.test(t)) kind = 'quota';
  else if (/resource_unavailable|placement_error|unavailable|out of stock|sold out|not available|no capacity|insufficient capacity/.test(t) || status === 412) kind = 'stock';
  else if (status === 403) kind = 'scope';
  else if (/invalid token|token is (invalid|expired|revoked)|unable to authenticate/.test(t)) kind = 'token';
  // Each variant is a whole key (a sentence with {placeholders}), never pieces put together: a translation needs the sentence.
  const key = {
    token: `{provider} did not accept this API token. Check that you copied all of it, and that it is not expired or deleted.${provider !== 'vultr' ? '' : device === 'phone' ? ' At Vultr, also allow Any IPv4 under Account › API › Access Control: a phone’s IP address changes with its network.' : ' At Vultr, also allow this computer’s IP address under Account › API › Access Control.'}`,
    scope: `This API token may only read. Make a new one with write access${p.scopes ? ' ({scopes})' : ''}.${said}`,
    ips: `Your {provider} account reached its limit of IP addresses (primary IPs). Free one: delete a server you no longer need, or an unused primary IP in the {provider} console (your project › Primary IPs). Then try again.${said}`,
    quota: `Your {provider} account reached its limit of servers or CPUs. Delete a server you no longer need, or ask {provider} to raise the limit.${said}`,
    stock: `{provider} has no free machine of this size in this region right now. Pick another region or size.${said}`,
    payment: `{provider} needs a payment method or a verified account before it creates a server. Add one in its console, then try again.${said}`,
    rate: '{provider} gets too many requests right now. Wait a minute, then try again.',
    other: `{provider} answered with an error${status ? ' ({status})' : ''}.${said}`,
  }[kind];
  const vars = { provider: p.name };
  if (msg) vars.message = msg;
  if (kind === 'scope' && p.scopes) vars.scopes = p.scopes;
  if (kind === 'other' && status) vars.status = status;
  return new ProviderError(kind, key, status, vars);
}

// ---------- the real http (main.cjs) ----------

/**
 * `http(method, path, body, {raw})` for one provider and token: JSON in and out, a ProviderError for any error answer.
 * The token is only in the header; nothing here logs.
 */
function makeHttp(provider, token, { fetchImpl = fetch, timeoutMs = 30_000, device = 'computer' } = {}) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error(`Unknown provider ${provider}`);
  const secret = String(token || '').trim();
  return async (method, path, body) => {
    let r;
    try {
      r = await fetchImpl(p.api + path, {
        method,
        headers: { authorization: `Bearer ${secret}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
        cache: 'no-store',
        redirect: 'error',
      });
    } catch {
      throw new ProviderError('network', device === 'phone' ? '{provider} cannot be reached from this phone right now. Check the internet connection and try again.' : '{provider} cannot be reached from this computer right now. Check the internet connection and try again.', 0, { provider: p.name });
    }
    const text = await r.text().catch(() => '');
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { message: '' };
    }
    if (!r.ok) throw plainError(provider, r.status, json, device);
    return json;
  };
}

/** A strong random password for providers that want one (Linode); never shown, never kept. */
function randomPassword(random = (n) => crypto.randomBytes(n)) {
  return `Td-${random(24).toString('base64url')}-9a`;
}

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');

// ---------- the providers ----------

/** Hetzner Cloud: prices per location (gross, EUR), memory in GB. */
const hetzner = {
  id: 'hetzner',
  name: 'Hetzner',
  api: 'https://api.hetzner.cloud/v1',
  kind: 'create',
  currency: 'EUR',
  tokenUrl: 'https://console.hetzner.com/',
  tokenHelp: 'Open your project › Security › API tokens › Generate API token, with Read & Write.',
  scopes: 'Read & Write',
  consoleUrl: () => 'https://console.hetzner.com/projects',
  async catalog(http) {
    const [loc, types] = await Promise.all([pages(http, '/locations', 'locations', 50), pages(http, '/server_types', 'server_types', 50)]);
    const regions = loc.map((l) => ({ id: l.name, label: [l.city, l.country && l.country.toUpperCase()].filter(Boolean).join(', ') || l.description || l.name, country: String(l.country || '').toLowerCase() }));
    const sizes = types
      .filter((t) => t.architecture === 'x86' && t.cpu_type === 'shared')
      .map((t) => {
        // `regions`: where it is sold now; `prices` also where it is listed but sold out (available false), so a
        // stand-in there says what it stands in for (tiersIn `instead`). A deprecated location is not listed.
        const listed = (t.locations || []).filter((l) => !l.deprecation).map((l) => l.name);
        const where = (t.locations || []).filter((l) => l.available !== false && !l.deprecation).map((l) => l.name);
        const prices = {};
        for (const p of t.prices || []) if (listed.includes(p.location)) prices[p.location] = Number(p.price_monthly?.gross);
        return { id: t.name, label: String(t.name).toUpperCase(), vcpus: t.cores, memGb: Math.round(t.memory), diskGb: t.disk, regions: where.filter((w) => Number.isFinite(prices[w])), prices, price: null, deprecated: !!(t.deprecated || t.deprecation) };
      })
      .filter((s) => s.regions.length || (!s.deprecated && Object.values(s.prices).some(Number.isFinite)))
      .map(({ deprecated, ...s }) => s);
    return { regions: regions.filter((r) => sizes.some((s) => s.regions.includes(r.id))), sizes, currency: 'EUR' };
  },
  async addKey(http, key) {
    try {
      return (await http('POST', '/ssh_keys', { name: `dreamshift ${key.md5.slice(0, 11)}`, public_key: key.publicKey })).ssh_key.id;
    } catch (err) {
      if (err.status !== 409) throw err;
      const found = await http('GET', `/ssh_keys?fingerprint=${encodeURIComponent(key.md5)}`);
      if (found.ssh_keys?.[0]) return found.ssh_keys[0].id;
      throw err;
    }
  },
  async create(http, { region, size, userData, keyId, requestId }) {
    for (let n = 1; ; n++) {
      const name = n === 1 ? NAME : `${NAME}-${n}`;
      try {
        const r = await http('POST', '/servers', { name, server_type: size, image: 'ubuntu-24.04', location: region, user_data: userData, start_after_create: true, labels: { taskdesk: 'server', ...(requestId ? { 'taskdesk-request': requestId } : {}) }, ...(keyId != null ? { ssh_keys: [keyId] } : {}) });
        return { id: String(r.server.id), name, ip: r.server.public_net?.ipv4?.ip || '' };
      } catch (err) {
        // A server of this name in the project already (uniqueness_error on the name): the next name.
        if (err.status === 409 && /name/i.test(err.message) && n < 5) continue;
        throw err;
      }
    }
  },
  async server(http, id) {
    const s = (await http('GET', `/servers/${encodeURIComponent(id)}`)).server;
    return { status: s.status, ip: s.public_net?.ipv4?.ip || '' };
  },
  /** The server of one request (its label), or null. */
  async find(http, { requestId }) {
    const r = await http('GET', `/servers?label_selector=${encodeURIComponent(`taskdesk-request=${requestId}`)}`);
    const s = (r.servers || []).find((x) => x.labels && x.labels['taskdesk-request'] === requestId);
    return s ? { id: String(s.id), name: s.name || NAME, ip: s.public_net?.ipv4?.ip || '' } : null;
  },
};

/** A paged list of Hetzner (page/per_page, meta.pagination.next_page). */
async function pages(http, path, key, perPage) {
  const out = [];
  for (let page = 1; page && page < 50; ) {
    const r = await http('GET', `${path}${path.includes('?') ? '&' : '?'}page=${page}&per_page=${perPage}`);
    out.push(...(r[key] || []));
    page = r.meta?.pagination?.next_page || null;
  }
  return out;
}

const DO_COUNTRY = { nyc: 'us', sfo: 'us', atl: 'us', ric: 'us', tor: 'ca', lon: 'gb', ams: 'nl', fra: 'de', sgp: 'sg', blr: 'in', syd: 'au' };

/** DigitalOcean: price_monthly in USD, memory in MB; the Basic regular sizes (s-<n>vcpu-<n>gb). */
const digitalocean = {
  id: 'digitalocean',
  name: 'DigitalOcean',
  api: 'https://api.digitalocean.com/v2',
  kind: 'create',
  currency: 'USD',
  tokenUrl: 'https://cloud.digitalocean.com/account/api/tokens',
  tokenHelp: 'Generate New Token. Full access, or custom scopes: droplet create and read, ssh_key create and read, tag create (marks the new droplet), regions, sizes and image read.',
  scopes: 'droplet:create, droplet:read, ssh_key:create, ssh_key:read, tag:create, regions:read, sizes:read, image:read',
  consoleUrl: (id) => `https://cloud.digitalocean.com/droplets/${encodeURIComponent(id)}`,
  async catalog(http) {
    const [reg, siz] = await Promise.all([http('GET', '/regions?per_page=200'), http('GET', '/sizes?per_page=200')]);
    const regions = (reg.regions || []).filter((r) => r.available).map((r) => ({ id: r.slug, label: r.name, country: DO_COUNTRY[String(r.slug).replace(/\d+$/, '')] || '' }));
    const sizes = (siz.sizes || [])
      .filter((s) => s.available && /^s-\d+vcpu-\d+gb$/.test(s.slug))
      .map((s) => ({ id: s.slug, label: s.slug, vcpus: s.vcpus, memGb: Math.round(s.memory / 1024), diskGb: s.disk, regions: s.regions || [], prices: {}, price: Number(s.price_monthly) }));
    return { regions: regions.filter((r) => sizes.some((s) => s.regions.includes(r.id))), sizes, currency: 'USD' };
  },
  async addKey(http, key) {
    try {
      return (await http('POST', '/account/keys', { name: `dreamshift ${key.md5.slice(0, 11)}`, public_key: key.publicKey })).ssh_key.id;
    } catch (err) {
      if (err.status !== 422) throw err;
      return (await http('GET', `/account/keys/${encodeURIComponent(key.md5)}`)).ssh_key.id;
    }
  },
  async create(http, { region, size, userData, keyId, requestId }) {
    // The tag first: a token without tag:create would otherwise make an unmarked droplet (or none) we cannot find again.
    if (requestId) {
      try {
        await http('POST', '/tags', { name: requestTag(requestId) });
      } catch (err) {
        if (err.status === 403 || err.kind === 'scope') throw new ProviderError('scope', 'This DigitalOcean token may not create tags. Make a new one with tag:create too (or Full access): Dreamshift marks the new droplet with a tag so it never makes a second one.', 403);
        if (err.status !== 422 && err.status !== 409) throw err; // the tag is there already (a retry): fine
      }
    }
    const r = await http('POST', '/droplets', { name: NAME, region, size, image: 'ubuntu-24-04-x64', user_data: userData, monitoring: true, ipv6: true, tags: requestId ? [requestTag(requestId)] : [], ...(keyId != null ? { ssh_keys: [keyId] } : {}) });
    return { id: String(r.droplet.id), name: NAME, ip: '' };
  },
  async server(http, id) {
    const d = (await http('GET', `/droplets/${encodeURIComponent(id)}`)).droplet;
    return { status: d.status, ip: (d.networks?.v4 || []).find((n) => n.type === 'public')?.ip_address || '' };
  },
  async find(http, { requestId }) {
    const r = await http('GET', `/droplets?tag_name=${encodeURIComponent(requestTag(requestId))}&per_page=200`);
    const d = (r.droplets || []).find((x) => hasTag(x.tags, requestId));
    return d ? { id: String(d.id), name: d.name || NAME, ip: (d.networks?.v4 || []).find((n) => n.type === 'public')?.ip_address || '' } : null;
  },
};

/** Vultr: monthly_cost in USD, ram in MB; the Regular Cloud Compute plans (vc2), user data in base64. */
const vultr = {
  id: 'vultr',
  name: 'Vultr',
  api: 'https://api.vultr.com/v2',
  kind: 'create',
  currency: 'USD',
  tokenUrl: 'https://my.vultr.com/settings/#settingsapi',
  tokenHelp: 'Account › API › Enable API. Under Access Control allow this computer’s IP address (or Any IPv4), else Vultr refuses the key.',
  scopes: 'the API key, with this computer’s IP address in Access Control',
  // On a phone: its IP address changes with its network (mobile data, Wi-Fi), so only Any IPv4 works.
  phone: {
    tokenHelp: 'Account › API › Enable API. Under Access Control allow Any IPv4 (a phone’s IP address changes with its network), else Vultr refuses the key.',
    scopes: 'the API key, with Any IPv4 in Access Control',
  },
  consoleUrl: (id) => `https://my.vultr.com/subs/?id=${encodeURIComponent(id)}`,
  async catalog(http) {
    const [reg, plans] = await Promise.all([http('GET', '/regions?per_page=500'), http('GET', '/plans?type=vc2&per_page=500')]);
    const regions = (reg.regions || []).map((r) => ({ id: r.id, label: [r.city, r.country].filter(Boolean).join(', '), country: String(r.country || '').toLowerCase() }));
    const sizes = (plans.plans || []).map((p) => ({ id: p.id, label: p.id, vcpus: p.vcpu_count, memGb: Math.round(p.ram / 1024), diskGb: p.disk, regions: p.locations || [], prices: { ...(p.location_cost || {}) }, price: Number(p.monthly_cost) }));
    return { regions: regions.filter((r) => sizes.some((s) => s.regions.includes(r.id))), sizes, currency: 'USD' };
  },
  async addKey(http, key) {
    const list = await http('GET', '/ssh-keys?per_page=500');
    const have = (list.ssh_keys || []).find((k) => String(k.ssh_key || '').split(/\s+/).slice(0, 2).join(' ') === key.publicKey);
    if (have) return have.id;
    return (await http('POST', '/ssh-keys', { name: `dreamshift ${key.md5.slice(0, 11)}`, ssh_key: key.publicKey })).ssh_key.id;
  },
  async create(http, { region, size, userData, keyId, requestId }) {
    const os = await http('GET', '/os?per_page=500');
    const ubuntu = (os.os || []).find((o) => /^Ubuntu 24\.04( LTS)? x64$/i.test(o.name));
    if (!ubuntu) throw new ProviderError('other', 'Vultr does not list Ubuntu 24.04 right now. Try again later or pick another provider.');
    const r = await http('POST', '/instances', { region, plan: size, os_id: ubuntu.id, label: NAME, hostname: NAME, user_data: b64(userData), enable_ipv6: true, backups: 'disabled', ...(requestId ? { tags: [requestTag(requestId)] } : {}), ...(keyId != null ? { sshkey_id: [keyId] } : {}) });
    return { id: String(r.instance.id), name: NAME, ip: realIp(r.instance.main_ip) };
  },
  async server(http, id) {
    const i = (await http('GET', `/instances/${encodeURIComponent(id)}`)).instance;
    return { status: i.status, ip: realIp(i.main_ip) };
  },
  async find(http, { requestId }) {
    const r = await http('GET', `/instances?tag=${encodeURIComponent(requestTag(requestId))}&per_page=500`);
    const i = (r.instances || []).find((x) => hasTag(x.tags, requestId));
    return i ? { id: String(i.id), name: i.label || NAME, ip: realIp(i.main_ip) } : null;
  },
};
const realIp = (ip) => (ip && ip !== '0.0.0.0' ? String(ip) : '');

/** Akamai (Linode): price.monthly USD (region_prices override), memory in MB; regions with Metadata (user data). */
const linode = {
  id: 'linode',
  name: 'Akamai (Linode)',
  api: 'https://api.linode.com/v4',
  kind: 'create',
  currency: 'USD',
  tokenUrl: 'https://cloud.linode.com/profile/tokens',
  tokenHelp: 'Create a Personal Access Token with Linodes: Read/Write.',
  scopes: 'Linodes: Read/Write',
  consoleUrl: (id) => `https://cloud.linode.com/linodes/${encodeURIComponent(id)}`,
  async catalog(http) {
    const [reg, types] = await Promise.all([http('GET', '/regions?page_size=500'), http('GET', '/linode/types?page_size=500')]);
    const regions = (reg.data || []).filter((r) => (r.capabilities || []).includes('Metadata') && r.status !== 'outage').map((r) => ({ id: r.id, label: r.label || r.id, country: String(r.country || '').toLowerCase() }));
    const all = regions.map((r) => r.id);
    const sizes = (types.data || [])
      .filter((t) => t.class === 'standard')
      .map((t) => {
        const monthly = (p) => (p && p.monthly != null ? Number(p.monthly) : p && p.hourly != null ? Math.round(Number(p.hourly) * 730 * 100) / 100 : null);
        const prices = {};
        for (const rp of t.region_prices || []) prices[rp.id] = monthly(rp);
        return { id: t.id, label: t.label || t.id, vcpus: t.vcpus, memGb: Math.round(t.memory / 1024), diskGb: Math.round(t.disk / 1024), regions: all, prices, price: monthly(t.price) };
      });
    return { regions, sizes, currency: 'USD' };
  },
  async addKey() {
    return null; // Linode takes the public key itself (authorized_keys), no key object.
  },
  async create(http, { region, size, userData, key, requestId }) {
    for (let n = 1; ; n++) {
      const name = n === 1 ? NAME : `${NAME}-${n}`;
      try {
        const r = await http('POST', '/linode/instances', { region, type: size, image: 'linode/ubuntu24.04', label: name, root_pass: randomPassword(), booted: true, metadata: { user_data: b64(userData) }, ...(requestId ? { tags: [requestTag(requestId)] } : {}), ...(key ? { authorized_keys: [key.publicKey] } : {}) });
        return { id: String(r.id), name, ip: (r.ipv4 || [])[0] || '' };
      } catch (err) {
        // A Linode of this label already: the next label.
        if (err.status === 400 && /label/i.test(err.message) && /unique|already|taken|use/i.test(err.message) && n < 5) continue;
        throw err;
      }
    }
  },
  async server(http, id) {
    const l = await http('GET', `/linode/instances/${encodeURIComponent(id)}`);
    return { status: l.status, ip: (l.ipv4 || [])[0] || '' };
  },
  async find(http, { requestId }) {
    // Every page (the API pages at 500): a server on page 2 must not look missing.
    let l = null;
    for (let page = 1, pages = 1; !l && page <= pages && page <= 50; page++) {
      const r = await http('GET', `/linode/instances?page=${page}&page_size=500`);
      pages = Number(r.pages) || 1;
      l = (r.data || []).find((x) => hasTag(x.tags, requestId)) || null;
    }
    return l ? { id: String(l.id), name: l.label || NAME, ip: (l.ipv4 || [])[0] || '' } : null;
  },
};

/**
 * Hostinger: no purchase here (a Hostinger VPS is a plan paid for months ahead; buying is the person's own step in
 * hPanel). It sets up a VPS the person bought and did not set up yet (state "initial"): Ubuntu 24.04 with Dreamshift's
 * script as the post-install script, which runs once after the install (/post_install.log on the VPS).
 */
const hostinger = {
  id: 'hostinger',
  name: 'Hostinger',
  api: 'https://developers.hostinger.com',
  kind: 'setup',
  currency: 'USD',
  tokenUrl: 'https://hpanel.hostinger.com/profile/api',
  tokenHelp: 'Profile › API › New token.',
  scopes: '',
  buyUrl: 'https://www.hostinger.com/vps-hosting',
  consoleUrl: (id) => `https://hpanel.hostinger.com/vps/${encodeURIComponent(id)}/overview`,
  /** The VPS that wait for their setup. */
  async waiting(http) {
    const list = await http('GET', '/api/vps/v1/virtual-machines');
    return (Array.isArray(list) ? list : list.data || [])
      .filter((v) => v.state === 'initial')
      .map((v) => ({ id: String(v.id), hostname: v.hostname || '', plan: v.plan || '', vcpus: v.cpus, memGb: Math.round((v.memory || 0) / 1024), diskGb: Math.round((v.disk || 0) / 1024), dataCenter: v.data_center_id, ip: (v.ipv4 || [])[0]?.address || '' }));
  },
  async setup(http, { vps, userData, key, requestId, retry = false }) {
    const templates = await http('GET', '/api/vps/v1/templates');
    const ubuntu = (Array.isArray(templates) ? templates : templates.data || []).find((t) => /^Ubuntu 24\.04( LTS)?$/i.test(String(t.name).trim()));
    if (!ubuntu) throw new ProviderError('other', 'Hostinger does not offer plain Ubuntu 24.04 for this VPS right now. Set it up in hPanel instead, with the user data from the setup page.');
    let dc = vps.dataCenter;
    if (!dc) dc = ((await http('GET', '/api/vps/v1/data-centers')) || [])[0]?.id;
    // A retry of the same request reuses the script of the try before (same name) only when its content still matches;
    // after onMiss() refreshes the setup token (or when content is missing), delete the stale script and make a new one.
    let script = retry && requestId ? await hostingerScript(http, requestId) : null;
    if (script && script.content !== userData) {
      await http('DELETE', `/api/vps/v1/post-install-scripts/${encodeURIComponent(script.id)}`).catch((err) => {
        if (err?.status !== 404) throw err;
      });
      script = null;
    }
    if (!script) script = await http('POST', '/api/vps/v1/post-install-scripts', { name: scriptName(requestId), content: userData });
    try {
      await http('POST', `/api/vps/v1/virtual-machines/${encodeURIComponent(vps.id)}/setup`, { template_id: ubuntu.id, data_center_id: dc, post_install_script_id: script.id, hostname: NAME, install_monarx: false, enable_backups: false, ...(key ? { ssh_keys: [key.publicKey] } : {}) });
    } catch (err) {
      // The script goes only when Hostinger surely refused; after no answer the setup may run with it.
      if (!mayHaveMade(err)) await http('DELETE', `/api/vps/v1/post-install-scripts/${encodeURIComponent(script.id)}`).catch(() => {});
      throw err;
    }
    return { id: vps.id, name: NAME, ip: vps.ip, scriptId: String(script.id) };
  },
  /** The post-install script holds the setup token: removed once the server reported that it started. */
  async dropScript(http, scriptId) {
    await http('DELETE', `/api/vps/v1/post-install-scripts/${encodeURIComponent(scriptId)}`);
  },
  async server(http, id) {
    const v = await http('GET', `/api/vps/v1/virtual-machines/${encodeURIComponent(id)}`);
    return { status: v.state, ip: (v.ipv4 || [])[0]?.address || '' };
  },
  /** The VPS of one request: only the VPS this request picked (`vps`, recorded before the setup call), only once it left
   *  "initial", and only when this request's script exists (proof that this request got to the setup call; a VPS set
   *  up by hand or by anything else is never taken). */
  async find(http, { requestId, vps }) {
    if (!vps) return null;
    const script = await hostingerScript(http, requestId);
    if (!script) return null;
    const v = await http('GET', `/api/vps/v1/virtual-machines/${encodeURIComponent(vps.id)}`);
    if (!v || v.state === 'initial') return null;
    return { id: String(vps.id), name: NAME, ip: (v.ipv4 || [])[0]?.address || vps.ip || '', scriptId: String(script.id) };
  },

};

const scriptName = (requestId, app = 'Dreamshift') => (requestId ? `${app} setup ${requestId}` : `${app} setup`);
/** Hostinger's post-install script of one request, or null. A request started before the rename to Dreamshift named
 *  its script "Taskdesk setup <request>": still found, so its retry takes it over (drop after 2027-06-30). */
async function hostingerScript(http, requestId) {
  const r = await http('GET', '/api/vps/v1/post-install-scripts');
  const names = [scriptName(requestId), scriptName(requestId, 'Taskdesk')];
  return (Array.isArray(r) ? r : r.data || []).find((x) => x && names.includes(x.name)) || null;
}

const PROVIDERS = { hetzner, digitalocean, vultr, linode, hostinger };

/**
 * Sign-in instead of a pasted token (not wired into the page yet; docs/deploy.md "Create it from the desktop app" says
 * what the maintainers must register). A provider gets a "Sign in with …" button once its client id is set here or in
 * TASKDESK_OAUTH_<PROVIDER>_CLIENT_ID: DigitalOcean (public client, authorization code + PKCE S256, loopback redirect
 * on any port; or Dynamic Client Registration at /v1/oauth/register), Akamai (an OAuth client from Cloud Manager;
 * no PKCE documented, so a public client gets the implicit flow). Hetzner, Vultr and Hostinger offer no OAuth.
 */
const OAUTH = {
  digitalocean: { authorize: 'https://cloud.digitalocean.com/v1/oauth/authorize', token: 'https://cloud.digitalocean.com/v1/oauth/token', scopes: digitalocean.scopes.split(', '), pkce: true },
  linode: { authorize: 'https://login.linode.com/oauth/authorize', token: 'https://login.linode.com/oauth/token', scopes: ['linodes:read_write'], pkce: false },
};
/** The client id for a provider's sign-in, or '' (then only the pasted token). */
const oauthClient = (provider, env = process.env) => (OAUTH[provider] && String(env[`TASKDESK_OAUTH_${provider.toUpperCase()}_CLIENT_ID`] || '')) || '';
/** The order on the page (keys 1–5). */
const ORDER = ['hetzner', 'digitalocean', 'vultr', 'linode', 'hostinger'];

/** A token as the page shows it: the first 4 and the last 4 characters. */
function maskToken(token) {
  const t = String(token || '').trim();
  if (t.length < 12) return '•'.repeat(Math.max(0, t.length));
  return `${t.slice(0, 4)}••••••••${t.slice(-4)}`;
}

/**
 * Create (or, Hostinger, set up) the server: the SSH key first when asked, then the machine, then its public IPv4
 * (polled: some providers give it only a few seconds later). onStep(key, vars) tells the page what happens (a text with {placeholders}, `fill` makes the English). Returns
 * {provider, id, name, ip, consoleUrl, scriptId?}.
 *
 * One server per request (createflow.cjs keeps the request on disk):
 * - knownId: the provider already gave this request's server id. Never create: check that server directly; when the
 *   provider does not know it (deleted, another project's token) a ProviderError of kind 'gone'.
 * - retry: a create call of this request may have gone out before. Look for its server first (`find`) and take it.
 *   When it is not there: with mayCreate false a ProviderError of kind 'wait' (too soon to be sure); else onMiss()
 *   gives the user data to create with (a new setup token, createflow.cjs).
 * - A create call without an answer: the lookup runs every 10 s for `lookupFor` ms; still nothing → the error carries
 *   `maybeMade: true`.
 * onSent() runs right before the create call goes out, onMade(made) as soon as the server's id is known.
 */
async function createServer({ provider, http, region, size, vps, userData, key, requestId = '', retry = false, knownId = '', mayCreate = true, onMiss = async () => undefined, onStep = () => {}, onSent = () => {}, onMade = () => {}, wait = (ms) => new Promise((r) => setTimeout(r, ms)), ipTries = 40, lookupFor = 120_000 }) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error(`Unknown provider ${provider}`);
  if (requestId && !validRequestId(requestId)) throw new Error('Bad request id');
  const lookup = async () => (requestId && p.find ? p.find(http, { requestId, vps }) : null);
  let made = null;
  if (knownId) {
    onStep('Checking the server of the try before');
    try {
      const s = await p.server(http, String(knownId));
      made = { id: String(knownId), name: NAME, ip: s.ip || '' };
      if (p.kind === 'setup') {
        const script = await hostingerScript(http, requestId).catch(() => null);
        if (script) made.scriptId = String(script.id);
      }
    } catch (err) {
      if (err.kind === 'token' || err.kind === 'network' || err.kind === 'rate') throw err;
      throw new ProviderError('gone', '{provider} does not show the server of the try before (id {id}) with this token. Maybe you deleted it, or this token belongs to another project. Dreamshift makes no new one until you check {provider}’s console and choose Forget it.', err.status || 0, { provider: p.name, id: String(knownId) });
    }
    onStep('Found it at {provider}: no second server', { provider: p.name });
  } else if (retry && requestId) {
    onStep('Checking for the server of the try before');
    // Fails closed: when the provider cannot say, nothing new is created.
    made = await lookup();
    if (made) onStep('Found it at {provider}: no second server', { provider: p.name });
    else if (!mayCreate) throw new ProviderError('wait', '{provider} did not answer the last create in time, and it does not list a server from it yet. Wait a few minutes and press Create again: Dreamshift checks again first.', 0, { provider: p.name });
    else userData = (await onMiss()) ?? userData;
  }
  if (!made) {
    try {
      if (p.kind === 'setup') {
        if (vps.hostname) onStep('Setting up {name} with Ubuntu 24.04', { name: vps.hostname });
        else onStep('Setting up your VPS with Ubuntu 24.04');
        await onSent();
        made = await p.setup(http, { vps, userData, key, requestId, retry });
      } else {
        let keyId = null;
        if (key) {
          onStep('Adding your SSH key');
          keyId = await p.addKey(http, key);
        }
        onStep('Creating the server at {provider}', { provider: p.name });
        await onSent();
        made = await p.create(http, { region, size, userData, key, keyId, requestId });
      }
    } catch (err) {
      if (!requestId || !mayHaveMade(err)) throw err;
      // No answer: the provider may have made it anyway (and may list it only a moment later). Look for a while.
      onStep('No answer from {provider}: checking whether it made the server', { provider: p.name });
      let found = null;
      for (let t = 0; !found && t < lookupFor; t += 10_000) {
        await wait(10_000);
        found = await lookup().catch(() => null);
      }
      if (!found) {
        err.maybeMade = true;
        throw err;
      }
      onStep('Found it at {provider}: no second server', { provider: p.name });
      made = found;
    }
  }
  await onMade(made);
  let ip = made.ip;
  for (let i = 0; !ip && i < ipTries; i++) {
    onStep('Waiting for its IP address');
    await wait(3000);
    try {
      ip = (await p.server(http, made.id)).ip;
    } catch (err) {
      if (err.kind === 'token' || err.kind === 'scope') throw err;
    }
  }
  return { provider, id: made.id, name: made.name, ip, consoleUrl: p.consoleUrl(made.id), ...(made.scriptId ? { scriptId: made.scriptId } : {}) };
}

module.exports = {
  fill,
  factsOf,
  NAME,
  newRequestId,
  requestTag,
  validRequestId,
  mayHaveMade,
  TIERS,
  PROVIDERS,
  ORDER,
  OAUTH,
  oauthClient,
  ProviderError,
  priceIn,
  pickSize,
  tiersIn,
  usualSize,
  formatPrice,
  whereOf,
  pickRegion,
  parsePublicKey,
  pickPublicKey,
  plainError,
  makeHttp,
  maskToken,
  randomPassword,
  createServer,
};
