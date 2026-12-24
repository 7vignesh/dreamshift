// Slack: the person talks to their Dreamshift agent in a direct message with a Slack app of their own (channels.ts is
// the chat). The person makes the app from our manifest (Settings › Messenger apps › Slack has the link), adds an app-level token
// (Socket Mode) and installs it to their workspace; Dreamshift keeps a WebSocket to Slack, so nothing needs a public
// address. Only Slack users on the person's allowlist reach the agent: a new user joins by sending the bot a one-time
// code (TD-…) in a direct message. Channels, group DMs, other users and other bots are ignored without an answer.
//
// Question cards come with buttons (Block Kit; a press sends the choice's number), audio clips are transcribed, files
// and images are attached by path, reactions map the agent's emoji to Slack's names. Commands: /taskdesk new|stop|help
// (Slack would refuse an unregistered /new), or new / stop / help as a plain message.
//
// Data per person: <data>/channels/slack/<person>/config.json (allowlist, the DM channel, the app's names) and
// secret.json (the bot token xoxb-… and the app-level token xapp-…), 0600 in a 0700 folder. Routes: routes/channels.ts.
// Plain fetch and Node's own WebSocket, no library.
import path from 'node:path';
import { MEDIA_MAX, readMediaFor } from './routes/media.ts';
import { addChannelApi } from './routes/channels.ts';
import { getPerson, isMultiplayer } from './people.ts';
import { asideUrls, BOLD, BOLD_ITALIC, BOLD_UNDER, botTaken, claimCode, dropCodes, unbold, inOrder, inbound, keyOf, linkCode, ownWords, pairSafe, personOfKey, registerChannel, saveFile, say, store, type Channel } from './channels.ts';
import { clip } from '../web/imagerefs.ts';

/** `names`: how each allowed user is called ("Ada Lovelace"), shown next to their id in Settings. */
type DmCursor = { channel: string; lastTs?: string };
type Config = { allow: string[]; names?: Record<string, string>; dms?: Record<string, DmCursor>; chatId: string | null; chatUser?: string | null; bot: string | null; botUserId: string | null; team: string | null; teamName: string | null; appId: string | null };
type Secret = { bot: string; app: string };
const files = store<Config, Secret>('slack', () => ({ allow: [], dms: {}, chatId: null, bot: null, botUserId: null, team: null, teamName: null, appId: null }));

export const slackAvailable = () => process.env.TASKDESK_SLACK !== 'off' && process.env.TASKDESK_DEMO !== '1';
const API = () => process.env.TASKDESK_SLACK_API || 'https://slack.com/api';

type State = 'off' | 'connecting' | 'connected' | 'error';
type Conn = { state: State; error?: string; stop: boolean; ws?: WebSocket };
const conns = new Map<string, Conn>();

export const isBotToken = (t: unknown): t is string => typeof t === 'string' && /^xoxb-[\w-]{20,}$/.test(t.trim());
export const isAppToken = (t: unknown): t is string => typeof t === 'string' && /^xapp-[\w-]{20,}$/.test(t.trim());

/** The app's slash commands: the new name first, the old one stays forever (no cost, and existing apps have it). */
export const SLASH_COMMANDS = ['/dreamshift', '/taskdesk'];

/** The app as Slack creates it from this manifest: a bot that reads and writes direct messages over Socket Mode. */
export const SLACK_MANIFEST = {
  display_information: { name: 'Dreamshift', description: 'Your Dreamshift agent in a direct message', background_color: '#1f2328' },
  features: {
    app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    bot_user: { display_name: 'Dreamshift', always_online: true },
    // /dreamshift, the product's new name, next to /taskdesk (kept for apps made before; `handle` takes any command of
    // this app the same way). A Slack app made from an older manifest gets /dreamshift once its manifest is updated.
    slash_commands: SLASH_COMMANDS.map((command) => ({ command, description: 'new: a fresh chat · stop: stop the agent · help', usage_hint: 'new | stop | help', should_escape: false })),
  },
  oauth_config: { scopes: { bot: ['chat:write', 'im:history', 'im:read', 'im:write', 'reactions:write', 'files:read', 'files:write', 'users:read', 'commands'] } },
  settings: { event_subscriptions: { bot_events: ['message.im'] }, interactivity: { is_enabled: true }, org_deploy_enabled: false, socket_mode_enabled: true, token_rotation_enabled: false },
};
export const manifestLink = () => `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(SLACK_MANIFEST))}`;

async function call<T = Record<string, unknown>>(token: string, method: string, body?: Record<string, unknown>): Promise<T> {
  const r = await fetch(`${API()}/${method}`, {
    method: 'POST',
    // Form-encoded: every method takes it (the read methods, users.info and bots.info, take no JSON); blocks and
    // file lists go as JSON strings.
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(Object.entries(body ?? {}).filter(([, v]) => v !== undefined).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])),
  });
  const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string } & T;
  if (!j.ok) {
    const e = new Error(`Slack ${method}: ${j.error ?? r.status}`) as Error & { code?: string };
    e.code = j.error;
    throw e;
  }
  return j;
}

// ---------- text ----------

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Markdown as Slack mrkdwn: *bold*, _italic_, ~strike~, code, code blocks, <url|label> links; the rest escaped. A
 *  link's address and a bare one are set aside as code is, so no mark rule runs inside them (`asideUrls`). `\u0000`
 *  (a part set aside) and `\u0001` (bold, until it becomes `*`) go first, as `\u0000` does in `toChatText`: a message
 *  that holds one of its own would be read as such a mark and come back as another part's text or as a stray star. */
export function toSlack(md: string): string {
  const blocks: string[] = [];
  let s = md.replace(/[\r\u0000\u0001]/g, '').replace(/```(?:[^\s`]*[ \t]*\n)?([\s\S]*?)```/g, (_m, code: string) => `\u0000${blocks.push('```' + esc(code.replace(/\n$/, '')) + '```') - 1}\u0000`);
  s = s.replace(/`([^`\n]+)`/g, (_m, code: string) => `\u0000${blocks.push('`' + esc(code) + '`') - 1}\u0000`);
  const aside = (m: string) => `\u0000${blocks.push(m) - 1}\u0000`;
  s = esc(s)
    .replace(/^#{1,6}\s+(.+)$/gm, (_m, h: string) => `\u0001${unbold(h)}\u0001`)
    .replace(/!\[[^\]]*\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (_m, url: string) => aside(url))
    .replace(/\[([^\]]+)\]\((https?:(?:[^()\s]|\([^()\s]*\))+)\)/gi, (_m, label: string, url: string) => `<${aside(url.replace(/\|/g, '%7C'))}|${label}>`);
  s = asideUrls(s, aside)
    .replace(BOLD_ITALIC, '\u0001_$1$2$3$4_\u0001')
    .replace(BOLD, '\u0001$1\u0001')
    .replace(BOLD_UNDER, '\u0001$1\u0001')
    .replace(/~~(.+?)~~/g, '~$1~')
    // A single star marks emphasis only with no space inside next to it, as in Markdown: `*.log and *.tmp` and `5 * 60 * 1000` keep their stars.
    .replace(/(^|[\s(])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?=[\s).,:;!?]|$)/g, '$1_$2_')
    .replace(/\u0001/g, '*')
    .replace(/\n{3,}/g, '\n\n');
  return s.replace(/\u0000(\d+)\u0000/g, (m, i: string) => blocks[Number(i)] ?? m).trim();
}

/** Slack's Block Kit section text limit. */
const SECTION_MAX = 3000;

/** Split formatted mrkdwn into section-sized pieces without clipping or cutting an escape/link/emoji. */
export function splitSection(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > SECTION_MAX) {
    let cut = rest.lastIndexOf('\n', SECTION_MAX);
    if (cut < SECTION_MAX / 2) cut = rest.lastIndexOf(' ', SECTION_MAX);
    if (cut < SECTION_MAX / 2) cut = pairSafe(rest, SECTION_MAX);
    // Never split a Slack entity (&amp; etc.) or an angle-bracket link/mention.
    const amp = rest.lastIndexOf('&', cut - 1);
    if (amp >= 0 && rest.lastIndexOf(';', cut - 1) < amp) {
      const end = rest.indexOf(';', amp);
      if (end >= cut && end - amp <= 8) cut = amp;
    }
    const lt = rest.lastIndexOf('<', cut - 1);
    if (lt > 0 && rest.lastIndexOf('>', cut - 1) < lt && rest.indexOf('>', lt) >= cut) cut = lt;
    if (cut < 1) cut = pairSafe(rest, SECTION_MAX);
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

/** A message as Slack sends it, back to plain text: links and mentions readable, &amp; &lt; &gt; decoded. */
export function fromSlack(t: string): string {
  return t
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, (_m, url: string, label: string) => (label === url.replace(/^https?:\/\//, '') ? url : `${label} (${url})`))
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/<(?:mailto|tel):([^|>]+)(?:\|([^>]+))?>/g, (_m, addr: string, label?: string) => label ?? addr)
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]+))?>/g, (_m, id: string, name?: string) => `@${name ?? id}`)
    .replace(/<#C[A-Z0-9]+\|([^>]*)>/g, '#$1')
    .replace(/<!subteam\^[^|>]+\|([^>]+)>/g, (_m, label: string) => (label.startsWith('@') ? label : `@${label}`))
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<!date\^[^|>]+\|([^>]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Slack's reaction names for the emoji the agent uses most; another one is skipped. */
const EMOJI: Record<string, string> = {
  '👍': '+1', '✅': 'white_check_mark', '🔍': 'mag', '📅': 'date', '🛠️': 'hammer_and_wrench', '🛠': 'hammer_and_wrench', '😂': 'joy', '❤️': 'heart',
  '🙏': 'pray', '👀': 'eyes', '🎉': 'tada', '🔥': 'fire', '👌': 'ok_hand', '🤔': 'thinking_face', '💡': 'bulb', '⏳': 'hourglass_flowing_sand',
  '📝': 'memo', '📧': 'email', '✈️': 'airplane', '🚗': 'car', '💰': 'moneybag', '😊': 'blush', '🙂': 'slightly_smiling_face', '👋': 'wave',
  '📌': 'pushpin', '📞': 'telephone_receiver', '🏠': 'house', '🍽️': 'fork_and_knife_with_plate', '⚠️': 'warning', '❌': 'x', '🚀': 'rocket', '💪': 'muscle',
};
export const reactionName = (emoji: string) => EMOJI[emoji] ?? EMOJI[emoji.replace(/️/g, '')] ?? null;

// ---------- state ----------

export type SlackStatus = { available: boolean; state: State; bot: string | null; team: string | null; allow: string[]; names: Record<string, string>; linked: boolean; manifest: string; error?: string; code?: string; link?: string; until?: number };

const isLinked = (person: string | null) => !!files.secret(person) && files.read(person).allow.length > 0;

export function slackStatus(person: string | null): SlackStatus {
  const cfg = files.read(person);
  const c = conns.get(keyOf(person));
  return {
    available: slackAvailable(),
    state: c?.state ?? 'off',
    bot: cfg.bot,
    team: cfg.teamName,
    allow: cfg.allow,
    names: Object.fromEntries(cfg.allow.map((a) => [a, cfg.names?.[a] ?? ''])),
    linked: isLinked(person),
    manifest: manifestLink(),
    ...(c?.error ? { error: c.error } : {}),
  };
}

/** Saves both tokens after Slack accepted them (the bot token's auth.test, a Socket Mode URL for the app token). */
export async function setTokens(person: string | null, bot: unknown, app: unknown): Promise<SlackStatus> {
  if (!slackAvailable()) throw new Error('Slack is off on this server (TASKDESK_SLACK=off).');
  if (!isBotToken(bot)) throw new Error('Paste the Bot User OAuth Token (it starts with xoxb-), from Install App in your app’s settings.');
  if (!isAppToken(app)) throw new Error('Paste the app-level token (it starts with xapp-), from Basic Information › App-Level Tokens, with the scope connections:write.');
  const b = bot.trim();
  const a = app.trim();
  const me = await call<{ user: string; user_id: string; team: string; team_id: string; bot_id: string }>(b, 'auth.test').catch((e: Error & { code?: string }) => {
    throw new Error(e.code === 'invalid_auth' || e.code === 'not_authed' || e.code === 'account_inactive' || e.code === 'token_revoked' ? 'Slack refused the bot token. Copy the Bot User OAuth Token (xoxb-) from Install App again.' : e.message);
  });
  await call(a, 'apps.connections.open').catch((e: Error & { code?: string }) => {
    throw new Error(e.code === 'invalid_auth' || e.code === 'not_allowed_token_type' ? 'Slack refused the app-level token: make one with the scope connections:write.' : e.message);
  });
  if (botTaken(files, person, (c) => c.botUserId === me.user_id)) throw new Error('Someone else on this server connected this Slack app already. Make an app of your own from the link above.');
  stop(person);
  files.setSecret(person, { bot: b, app: a });
  files.write(person, { bot: me.user, botUserId: me.user_id, team: me.team_id, teamName: me.team, appId: await appIdOf(b, me.bot_id) });
  void connect(person);
  await waitUp(person);
  return slackStatus(person);
}

/** The app's id, for the link that opens its direct message (bots.info; null when Slack does not say). */
async function appIdOf(token: string, botId?: string): Promise<string | null> {
  const id = botId ?? (await call<{ bot_id?: string }>(token, 'auth.test').catch(() => null))?.bot_id;
  if (!id) return null;
  const r = await call<{ bot?: { app_id?: string } }>(token, 'bots.info', { bot: id }).catch(() => null);
  return r?.bot?.app_id ?? null;
}

/** A one-time code the person sends the app in a direct message; that Slack user may write then. */
export function slackLink(person: string | null): SlackStatus {
  const cfg = files.read(person);
  if (!cfg.bot || !files.secret(person)) throw new Error('Add the tokens first.');
  const { code, until } = linkCode(person, 'slack');
  const link = cfg.appId && cfg.team ? `https://slack.com/app_redirect?app=${cfg.appId}&team=${cfg.team}` : undefined;
  return { ...slackStatus(person), code, until, ...(link ? { link } : {}) };
}

/** Who may write (Slack user ids, U… or W…); the person only. */
export function setSlackAllow(person: string | null, ids: unknown): SlackStatus {
  const list = (Array.isArray(ids) ? ids : [ids]).map((x) => String(x ?? '').trim().toUpperCase());
  if (list.some((x) => !/^[UW][A-Z0-9]{6,14}$/.test(x))) throw new Error('Slack user ids look like U012AB3CD (profile › ⋯ › Copy member ID).');
  // The chat's reply address follows the list: a user taken off it gets nothing more (scheduled runs included) until
  // an allowed user writes. Whose DM it is: `chatUser`, else (written before it) the DM cursor of that channel.
  const { chatId, chatUser, dms = {} } = files.read(person);
  const owner = chatUser ?? Object.entries(dms).find(([, d]) => d.channel === chatId)?.[0];
  const keep = !!chatId && !!owner && list.includes(owner);
  files.write(person, { allow: [...new Set(list)], dms: Object.fromEntries(Object.entries(dms).filter(([user]) => list.includes(user))), ...(chatId && !keep ? { chatId: null, chatUser: null } : {}) });
  return slackStatus(person);
}

/** Forgets the tokens and who may write, and stops. */
export function slackUnlink(person: string | null): SlackStatus {
  stop(person);
  dropCodes(person, 'slack');
  files.setSecret(person, null);
  files.write(person, { bot: null, botUserId: null, team: null, teamName: null, appId: null, allow: [], names: {}, dms: {}, chatId: null, chatUser: null });
  seenByPerson.delete(keyOf(person));
  conns.delete(keyOf(person));
  return slackStatus(person);
}

function stop(person: string | null) {
  const c = conns.get(keyOf(person));
  if (!c) return;
  c.stop = true;
  try {
    c.ws?.close();
  } catch {
    // already closed
  }
}

async function waitUp(person: string | null) {
  for (let i = 0; i < 40; i++) {
    const s = conns.get(keyOf(person))?.state;
    if (s === 'connected' || s === 'error') return;
    await new Promise((r) => setTimeout(r, 250));
  }
}

// ---------- Socket Mode ----------

type SlackFile = { id: string; name?: string; mimetype?: string; size?: number; url_private_download?: string; subtype?: string };
type MsgEvent = { type: 'message'; channel: string; channel_type?: string; user?: string; bot_id?: string; subtype?: string; text?: string; ts: string; files?: SlackFile[] };
type Envelope = { type: string; envelope_id?: string; payload?: Record<string, unknown>; reason?: string };

const SEEN_MAX = 500;
const seenByPerson = new Map<string, Set<string>>();

function isNewMessage(person: string | null, channel: string, ts: string): boolean {
  const key = keyOf(person);
  let seen = seenByPerson.get(key);
  if (!seen) {
    seen = new Set();
    seenByPerson.set(key, seen);
  }
  const id = `${channel}:${ts}`;
  if (seen.has(id)) return false;
  seen.add(id);
  if (seen.size > SEEN_MAX) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  return true;
}

function compareTs(a: string, b: string): number {
  const [aSec = '0', aFrac = '0'] = a.split('.');
  const [bSec = '0', bFrac = '0'] = b.split('.');
  const secDiff = Number(aSec) - Number(bSec);
  if (secDiff !== 0) return secDiff;
  return Number(aFrac.padEnd(6, '0')) - Number(bFrac.padEnd(6, '0'));
}

function recordDmCursor(person: string | null, user: string, channel: string, ts?: string) {
  const cfg = files.read(person);
  const dms = { ...(cfg.dms ?? {}) };
  const prev = dms[user];
  const nextTs = ts && (!prev?.lastTs || compareTs(ts, prev.lastTs) > 0) ? ts : prev?.lastTs;
  if (prev?.channel === channel && prev?.lastTs === nextTs) return;
  dms[user] = { channel, ...(nextTs ? { lastTs: nextTs } : {}) };
  files.write(person, { dms });
}

async function connect(person: string | null) {
  const key = keyOf(person);
  const sec = files.secret(person);
  if (!sec) return;
  const conn: Conn = { state: 'connecting', stop: false };
  conns.set(key, conn);
  let tries = 0;
  while (!conn.stop) {
    try {
      const { url } = await call<{ url: string }>(sec.app, 'apps.connections.open');
      // Stopped (new tokens, Disconnect) while Slack answered: no connection with the old tokens.
      if (conn.stop) break;
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(url);
        conn.ws = ws;
        // Slack sends WebSocket Ping frames (kept alive by the runtime) and JSON events; close only if 5 minutes pass without an event.
        let quiet: NodeJS.Timeout | undefined;
        // A dead line may never finish the close handshake (as in discord.ts): go on without it.
        const drop = () => {
          ws.close();
          setTimeout(resolve, 5000).unref();
        };
        const alive = () => {
          clearTimeout(quiet);
          quiet = setTimeout(drop, 5 * 60_000);
        };
        ws.onopen = alive;
        ws.onmessage = (m) => {
          if (conn.stop) return void ws.close();
          alive();
          let env: Envelope;
          try {
            env = JSON.parse(String(m.data)) as Envelope;
          } catch {
            return;
          }
          if (env.envelope_id) ws.send(JSON.stringify({ envelope_id: env.envelope_id }));
          if (env.type === 'hello') {
            conn.state = 'connected';
            conn.error = undefined;
            tries = 0;
            console.log(`[slack] ${key}: connected as @${files.read(person).bot}`);
            // Saved before the app id was known: fill it in now.
            if (!files.read(person).appId) void appIdOf(sec.bot).then((appId) => appId && files.write(person, { appId }));
            void inOrder(`slack:${key}`, () => catchUp(person, sec.bot)).catch((e) => console.error(`[slack] ${key}: catch-up ${(e as Error).message}`));
          } else if (env.type === 'disconnect') {
            // Slack sends reason="warning" ~10s before a scheduled refresh; keep the live socket until refresh/close.
            if (env.reason !== 'warning') drop();
          } else void inOrder(`slack:${key}`, () => handle(person, sec.bot, env)).catch((e) => console.error(`[slack] ${key}: ${(e as Error).message}`));
        };
        ws.onclose = () => {
          clearTimeout(quiet);
          resolve();
        };
        ws.onerror = () => reject(new Error('WebSocket error'));
      });
    } catch (e) {
      if (conn.stop) break;
      const err = e as Error & { code?: string };
      if (err.code === 'invalid_auth' || err.code === 'not_authed' || err.code === 'account_inactive' || err.code === 'token_revoked') {
        conn.state = 'error';
        conn.error = 'Slack refused the app-level token. Add the tokens again.';
        console.error(`[slack] ${key}: token refused`);
        return;
      }
      console.error(`[slack] ${key}: ${err.message}`);
    }
    if (conn.stop) break;
    conn.state = 'connecting';
    tries++;
    await new Promise((r) => setTimeout(r, Math.min(60_000, 1000 * 2 ** Math.min(tries, 6))));
  }
  conn.state = 'off';
}

function allowed(person: string | null, user: string | undefined, text: string): 'yes' | 'joined' | 'no' {
  if (!user) return 'no';
  const cfg = files.read(person);
  if (user === cfg.botUserId) return 'no';
  if (cfg.allow.includes(user)) return 'yes';
  if (claimCode('slack', person, text)) {
    files.write(person, { allow: [...cfg.allow, user] });
    return 'joined';
  }
  return 'no';
}

/** The user's display name, kept for Settings (users:read). */
async function rememberName(person: string | null, token: string, user: string) {
  const r = await call<{ user?: { real_name?: string; name?: string; profile?: { display_name?: string } } }>(token, 'users.info', { user }).catch(() => null);
  const u = r?.user;
  const name = u?.real_name || u?.profile?.display_name || u?.name || '';
  const cfg = files.read(person);
  if (name && cfg.names?.[user] !== name) files.write(person, { names: { ...cfg.names, [user]: name } });
}

/** "new", "stop", "help" as a plain message or from /taskdesk: the core's commands. */
const asCommand = (t: string) => (/^\/?(new|neu|stop|help|start)$/i.test(t.trim()) ? `/${t.trim().replace(/^\//, '').toLowerCase()}` : t);

type HistoryRes = {
  messages?: Omit<MsgEvent, 'channel' | 'channel_type'>[];
  has_more?: boolean;
  response_metadata?: { next_cursor?: string };
};

/** A missed message older than this does not run (as on Discord and WhatsApp). */
const MISSED_MAX = 24 * 3_600_000;

async function catchUp(person: string | null, token: string) {
  const cfg = files.read(person);
  if (!cfg.allow.length) return;
  for (const user of cfg.allow) {
    let dm = files.read(person).dms?.[user];
    if (!dm?.channel || !dm.lastTs) {
      const opened = await call<{ channel?: { id?: string; latest?: { ts?: string } } }>(token, 'conversations.open', {
        users: user,
        return_im: true,
      }).catch(() => null);
      const chan = opened?.channel?.id;
      if (!chan) continue;
      if (!dm?.lastTs) {
        recordDmCursor(person, user, chan, opened?.channel?.latest?.ts);
        continue;
      }
      recordDmCursor(person, user, chan, dm.lastTs);
      dm = { channel: chan, lastTs: dm.lastTs };
    }
    const collected: Omit<MsgEvent, 'channel' | 'channel_type'>[] = [];
    let cursor: string | undefined;
    let failed = false;
    while (true) {
      const page = await call<HistoryRes>(token, 'conversations.history', {
        channel: dm.channel,
        oldest: dm.lastTs,
        inclusive: false,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      }).catch(() => null);
      if (!page) {
        failed = true;
        break;
      }
      for (const m of page.messages ?? []) collected.push(m);
      const next = page.response_metadata?.next_cursor;
      if (!page.has_more || !next) break;
      cursor = next;
    }
    // Collect all pages before dispatching or advancing the cursor so a mid-pagination failure does not skip older messages.
    if (failed || !collected.length) continue;
    const missed = collected
      .filter((m) => m.type === 'message' && !m.bot_id && (!m.subtype || m.subtype === 'file_share') && m.user === user && compareTs(m.ts, dm!.lastTs!) > 0)
      .sort((a, b) => compareTs(a.ts, b.ts));
    let told = false;
    for (const m of missed) {
      if (Date.now() - Number(m.ts.split('.')[0]) * 1000 <= MISSED_MAX) {
        await handleMessageEvent(person, token, { ...m, channel: dm.channel, channel_type: 'im' });
      } else {
        recordDmCursor(person, user, dm.channel, m.ts);
        if (!told) {
          told = true;
          await call(token, 'chat.postMessage', {
            channel: dm.channel,
            text: ownWords(person, 'Dreamshift was away. Your messages from more than 24 hours ago did not run: send them again if you still need them.'),
          }).catch(() => {});
        }
      }
    }
  }
}

async function handle(person: string | null, token: string, env: Envelope) {
  const p = env.payload ?? {};
  if (env.type === 'slash_commands') {
    const user = String(p.user_id ?? '');
    if (allowed(person, user, '') !== 'yes') return;
    // The command may come from any direct message (also one with a colleague, where the bot cannot write): the
    // answers go to the user's direct message with the app.
    const dm = await call<{ channel?: { id?: string } }>(token, 'conversations.open', { users: user }).catch(() => null);
    if (!dm?.channel?.id) return;
    files.write(person, { chatId: dm.channel.id, chatUser: user });
    recordDmCursor(person, user, dm.channel.id);
    return inbound(person, 'slack', { text: asCommand(String(p.text ?? '').trim() || 'help') });
  }
  if (env.type === 'interactive' && p.type === 'block_actions') {
    const user = (p.user as { id?: string } | undefined)?.id;
    const act = (p.actions as { value?: string }[] | undefined)?.[0];
    const chan = (p.channel as { id?: string } | undefined)?.id ?? '';
    const msg = p.message as { ts?: string; blocks?: { type: string }[] } | undefined;
    // "<card id>:<n>": the card the buttons belong to, so a button of an old card picks nothing.
    const pick = /^(?:([\w-]{1,40}):)?(\d{1,2})$/.exec(act?.value ?? '');
    if (allowed(person, user, '') !== 'yes' || !chan.startsWith('D') || !pick) return;
    // The buttons go once a choice is taken: the message keeps its text.
    if (msg?.ts) await call(token, 'chat.update', { channel: chan, ts: msg.ts, blocks: (msg.blocks ?? []).filter((b) => b.type !== 'actions') }).catch(() => {});
    return inbound(person, 'slack', { text: pick[2], pick: true, ...(pick[1] ? { card: pick[1] } : {}) });
  }
  if (env.type !== 'events_api') return;
  await handleMessageEvent(person, token, (p.event ?? {}) as MsgEvent);
}

async function handleMessageEvent(person: string | null, token: string, ev: MsgEvent) {
  if (ev.type !== 'message' || ev.channel_type !== 'im' || ev.bot_id) return;
  if (ev.subtype && ev.subtype !== 'file_share') return;
  const text = fromSlack(ev.text ?? '').trim();
  const who = allowed(person, ev.user, text);
  if (who === 'no') {
    console.log(`[slack] ${keyOf(person)}: ignored a message from a user not on the allowlist`);
    return;
  }
  if (ev.ts && !isNewMessage(person, ev.channel, ev.ts)) return;
  files.write(person, { chatId: ev.channel, chatUser: ev.user ?? null });
  if (ev.user) recordDmCursor(person, ev.user, ev.channel, ev.ts);
  if (who === 'joined') {
    void rememberName(person, token, ev.user!);
    return say(person, ownWords(person, 'Linked. This chat is your Dreamshift agent now. Write to start. /taskdesk help shows the commands.'), [], { via: slackChannel });
  }
  let audio: Buffer | undefined;
  const got: string[] = [];
  // A file that cannot be loaded never takes the message and its text with it.
  let lost = false;
  for (const f of ev.files ?? []) {
    try {
      if ((f.size ?? 0) > 100_000_000) throw new Error('over 100 MB');
      // The bot token goes only to Slack's own file host (an external file may point anywhere).
      if (!f.url_private_download || (!/^https:\/\/files\.slack\.com\//.test(f.url_private_download) && !process.env.TASKDESK_SLACK_API)) throw new Error("not on Slack's file host");
      const r = await fetch(f.url_private_download, { headers: { authorization: `Bearer ${token}` } });
      // Without access Slack answers with its sign-in page: not a file.
      if (!r.ok || /text\/html/.test(r.headers.get('content-type') ?? '')) throw new Error(r.ok ? 'no access' : `HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      // An audio clip recorded in Slack is a voice note; other audio files stay files.
      if (!audio && (f.subtype === 'slack_audio' || /^audio\//.test(f.mimetype ?? '')) && !text) audio = buf;
      else got.push(saveFile(buf, f.name ?? `slack-${f.id}`, 'sl', person));
    } catch (e) {
      console.error(`[slack] ${keyOf(person)}: a file did not load: ${(e as Error).message}`);
      lost = true;
    }
  }
  if (lost) void say(person, ownWords(person, '⚠️ Dreamshift could not load a file from your message (files up to 100 MB).'), [], { via: slackChannel });
  await inbound(person, 'slack', { text: asCommand(text), audio, files: got, native: { channel: ev.channel, ts: ev.ts } });
}

// ---------- the adapter ----------

const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

export const slackChannel: Channel = {
  id: 'slack',
  label: 'Slack',
  available: slackAvailable,
  // Live only with someone to write to: a linked user and the direct message they opened.
  live: (person) => conns.get(keyOf(person))?.state === 'connected' && isLinked(person) && !!files.read(person).chatId,
  linked: isLinked,
  format: toSlack,
  // Below Slack's 3000 for a block: escaping (&amp; …) makes the text a little longer.
  maxLen: 2800,
  commands: 'new (or /taskdesk new): start a fresh chat\nstop (or /taskdesk stop): stop what I am doing',
  buttons: true,
  async send(person, msg) {
    const sec = files.secret(person);
    const chat = files.read(person).chatId;
    if (!sec || !chat) return;
    for (const [i, part] of msg.parts.entries()) {
      const last = i === msg.parts.length - 1;
      const body: Record<string, unknown> = { channel: chat, text: part, unfurl_links: false, unfurl_media: false };
      if (last && msg.choices?.length) {
        body.blocks = [
          ...splitSection(part).map((text) => ({ type: 'section', text: { type: 'mrkdwn', text } })),
          { type: 'actions', elements: msg.choices.slice(0, 25).map((c, n) => ({ type: 'button', action_id: `pick_${n + 1}`, value: msg.card ? `${msg.card}:${n + 1}` : String(n + 1), text: { type: 'plain_text', text: clip(`${n + 1}. ${c.label}`, 75), emoji: true } })) },
        ];
      }
      await call(sec.bot, 'chat.postMessage', body);
    }
    for (const f of msg.media) {
      const data = readMediaFor(person, f, MEDIA_MAX);
      if (!data) continue;
      const up = await call<{ upload_url: string; file_id: string }>(sec.bot, 'files.getUploadURLExternal', { filename: path.basename(f), length: data.length });
      // The upload itself takes the raw bytes. Slack answers 200 when it took them; anything else is a failure, and the
      // file is not completed as if it had been sent (the agent, with strict, hears that it did not go out).
      const r = await fetch(up.upload_url, { method: 'POST', body: data });
      if (!r.ok) throw new Error(`Slack did not take ${path.basename(f)}: HTTP ${r.status}`);
      await call(sec.bot, 'files.completeUploadExternal', { files: [{ id: up.file_id, title: IMAGE.has(path.extname(f).toLowerCase()) ? '' : path.basename(f) }], channel_id: chat });
    }
  },
  async react(person, native, emoji) {
    const sec = files.secret(person);
    const n = native as { channel: string; ts: string } | undefined;
    if (!sec || !n) throw new Error('Slack is not connected');
    const name = emoji ? reactionName(emoji) : null;
    if (!name) return;
    await call(sec.bot, 'reactions.add', { channel: n.channel, timestamp: n.ts, name }).catch((e: Error & { code?: string }) => {
      if (e.code !== 'already_reacted' && e.code !== 'invalid_name') throw e;
    });
  },
};
registerChannel(slackChannel);

export function startSlack() {
  if (!slackAvailable()) return;
  // On a shared server only the people it still has (a person taken off keeps their files, not their app).
  for (const k of files.people()) {
    const p = personOfKey(k);
    if (p === null || !isMultiplayer() || getPerson(p)) void connect(p);
  }
}

addChannelApi('slack', {
  available: slackAvailable,
  status: slackStatus,
  setup: (person, body) => setTokens(person, body.bot, body.app),
  link: slackLink,
  allow: setSlackAllow,
  unlink: slackUnlink,
});
