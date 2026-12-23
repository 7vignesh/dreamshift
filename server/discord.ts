// Discord: the person talks to their Dreamshift agent in a direct message with a Discord bot of their own (channels.ts is
// the chat). The person makes an application in Discord's developer portal, copies its bot token here and adds the bot
// to one of their servers (Discord lets a user write to a bot only when they share a server); Dreamshift keeps the bot's
// Gateway WebSocket open, so nothing needs a public address. Only Discord users on the person's allowlist reach the
// agent: a new user joins by sending the bot a one-time code (TD-…) in a direct message. Server channels, other users
// and other bots are ignored without an answer (the bot asks for direct messages only, so it never reads a server).
//
// Question cards come with buttons (a press sends the choice's number), voice messages are transcribed, files and
// images are attached by path, the agent's emoji go on the person's message. Commands: /new, /stop, /help (registered
// for direct messages with the bot), or new / stop / help as a plain message.
//
// Messages sent while Dreamshift was off, asleep or offline are fetched on the next Gateway session (`catchUp`).
//
// Data per person: <data>/channels/discord/<person>/config.json (allowlist, the DM channel, the last message handled
// in each linked user's DM, the bot's names) and secret.json (the bot token), 0600 in a 0700 folder. Routes:
// routes/channels.ts. Plain fetch and Node's own WebSocket.
import path from 'node:path';
import { MEDIA_MAX, readMediaFor } from './routes/media.ts';
import { addChannelApi } from './routes/channels.ts';
import { getPerson, isMultiplayer } from './people.ts';
import { botTaken, claimCode, dropCodes, inOrder, inbound, keyOf, linkCode, ownWords, personOfKey, registerChannel, saveFile, say, store, unbold, BOLD, BOLD_ITALIC, BOLD_UNDER, type Channel } from './channels.ts';
import { serverTextIn } from '../web/i18n/server.ts';
import { clip } from '../web/imagerefs.ts';

/** `names`: how each allowed user is called ("Ada"), shown next to their id in Settings. `dms`: each allowed user's
 *  direct message and the last message handled there. */
type Config = { allow: string[]; names?: Record<string, string>; dms?: Record<string, { channel: string; last: string }>; chatId: string | null; chatUser?: string | null; bot: string | null; botUserId: string | null; appId: string | null };
type Secret = { token: string };
const files = store<Config, Secret>('discord', () => ({ allow: [], chatId: null, bot: null, botUserId: null, appId: null }));

export const discordAvailable = () => process.env.TASKDESK_DISCORD !== 'off' && process.env.TASKDESK_DEMO !== '1';
const API = () => process.env.TASKDESK_DISCORD_API || 'https://discord.com/api/v10';
const GATEWAY = () => process.env.TASKDESK_DISCORD_GATEWAY || 'wss://gateway.discord.gg';

type State = 'off' | 'connecting' | 'connected' | 'error';
type Conn = { state: State; error?: string; stop: boolean; ws?: WebSocket };
const conns = new Map<string, Conn>();

/** Three dot-separated base64url parts (user id, time, signature). */
export const isBotToken = (t: unknown): t is string => typeof t === 'string' && /^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/.test(t.trim());

/**
 * Gateway intents: direct messages, plus servers and their messages without content (not the privileged
 * Message Content intent), only to see that an allowed person wrote to the bot in a server and point them to the DM.
 */
const INTENTS = (1 << 12) | (1 << 9) | (1 << 0);
/** A server this small (the person, the bot, maybe one more) is the person's own place for the bot: a message there is meant for it. */
const SMALL_SERVER = 3;
/** Last "write to me in a DM" hint per user, so a busy channel gets it at most every 10 min. */
const hinted = new Map<string, number>();
/** Message flag of a voice message (an ogg clip recorded in Discord). */
const VOICE_FLAG = 1 << 13;

type DiscordError = Error & { status?: number; code?: number };

async function call<T = Record<string, unknown>>(token: string, method: string, route: string, body?: unknown, retried = false): Promise<T> {
  const form = body instanceof FormData;
  const r = await fetch(`${API()}${route}`, {
    method,
    headers: { authorization: `Bot ${token}`, 'user-agent': 'DiscordBot (https://github.com/dreamshiftdev/dreamshift, 1)', ...(body && !form ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  });
  if (r.status === 429 && !retried) {
    const j = (await r.json().catch(() => ({}))) as { retry_after?: number };
    await new Promise((res) => setTimeout(res, Math.min(10_000, Math.ceil((j.retry_after ?? 1) * 1000))));
    return call(token, method, route, body, true);
  }
  if (r.status === 204) return {} as T;
  const j = (await r.json().catch(() => ({}))) as T & { message?: string; code?: number };
  if (!r.ok) {
    // Ids and interaction tokens stay out of the log (a token answers for that interaction for 15 minutes).
    const shown = route.replace(/^\/interactions\/[^/]+\/[^/]+/, '/interactions/…').replace(/([/=])\d{6,}/g, '$1…');
    const e = new Error(`Discord ${method} ${shown}: ${j.message ?? r.status}`) as DiscordError;
    e.status = r.status;
    e.code = j.code;
    throw e;
  }
  return j;
}

// ---------- text ----------

/** A table's cell for a code block, where Discord reads no marks: without the marks of bold, strike and inline code, a
 *  link as "label (url)", `\|` as `|`. `back` gives the inline code set aside before. */
const cellText = (cell: string, back: (t: string) => string): string =>
  cell
    .replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (_m, label: string, url: string) => (label === url ? url : `${label} (${url})`))
    .replace(BOLD_ITALIC, '$1$2$3$4')
    .replace(BOLD, '$1')
    .replace(BOLD_UNDER, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/\u0000\d+\u0000/g, (m) => back(m).replace(/^`([^`]+)`$/, '$1'))
    .replace(/\\\|/g, '|')
    .trim();

/** A Markdown table as text, its columns padded to line up: without their marks the cells are shorter than written. */
function tableText(table: string, back: (t: string) => string): string {
  const rows = table.trim().split('\n').map((r) => r.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => cellText(c, back)));
  const len = (c: string) => [...c].length;
  // The second row is the line under the head: as wide as its column.
  const widths = rows[0].map((_c, i) => Math.max(3, ...rows.map((r, n) => (n === 1 ? 0 : len(r[i] ?? '')))));
  return rows.map((r, n) => `| ${r.map((c, i) => (n === 1 ? '-'.repeat(widths[i] ?? 3) : c + ' '.repeat(Math.max(0, (widths[i] ?? 0) - len(c))))).join(' | ')} |`).join('\n');
}

/** Markdown as Discord shows it: nearly the same; images become their address, deep headings bold, tables code.
 *  `\u0000` goes first, as in `toChatText`: it is the mark a part set aside carries, so a message that holds one of its
 *  own would be read as such a part and come back as another part's text. */
export function toDiscord(md: string): string {
  const blocks: string[] = [];
  const aside = (m: string) => `\u0000${blocks.push(m) - 1}\u0000`;
  const back = (t: string) => t.replace(/\u0000(\d+)\u0000/g, (m, i: string) => blocks[Number(i)] ?? m);
  let s = md
    .replace(/[\r\u0000]/g, '')
    .replace(/```[\s\S]*?```/g, aside)
    .replace(/`([^`\n]+)`/g, aside);
  s = s
    .replace(/!\[[^\]]*\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, '$1')
    .replace(/^#{4,6}\s+(.+)$/gm, (_m, h: string) => `**${unbold(h)}**`)
    // A markdown table: Discord draws none, so it goes as a code block (columns stay aligned).
    .replace(/(^\|.*\|[ \t]*\n\|[ \t:|-]+\|[ \t]*\n(?:\|.*\|[ \t]*(?:\n|$))*)/gm, (t) => `\`\`\`\n${tableText(t, back)}\n\`\`\`\n`)
    .replace(/\n{3,}/g, '\n\n');
  return back(s).trim();
}

/** A message as Discord sends it, back to plain text: mentions readable. */
export const fromDiscord = (t: string, names: Record<string, string> = {}) =>
  t
    .replace(/<@!?(\d+)>/g, (_m, id: string) => `@${names[id] ?? id}`)
    .replace(/<a?:(\w+):\d+>/g, ':$1:')
    .replace(/<t:(\d+)(?::\w)?>/g, (m, s: string) => {
      const d = new Date(Number(s) * 1000);
      return Number.isNaN(d.getTime()) ? m : d.toISOString();
    });

// ---------- state ----------

export type DiscordStatus = { available: boolean; state: State; bot: string | null; allow: string[]; names: Record<string, string>; linked: boolean; invite?: string; error?: string; code?: string; link?: string; until?: number };

const isLinked = (person: string | null) => !!files.secret(person) && files.read(person).allow.length > 0;

/** The page that adds the bot to one of the person's servers (no permissions: it only writes direct messages). */
const inviteLink = (appId: string) => `https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot+applications.commands&permissions=0`;

export function discordStatus(person: string | null): DiscordStatus {
  const cfg = files.read(person);
  const c = conns.get(keyOf(person));
  return {
    available: discordAvailable(),
    state: c?.state ?? 'off',
    bot: cfg.bot,
    allow: cfg.allow,
    names: Object.fromEntries(cfg.allow.map((a) => [a, cfg.names?.[a] ?? ''])),
    linked: isLinked(person),
    ...(cfg.appId && files.secret(person) ? { invite: inviteLink(cfg.appId) } : {}),
    ...(c?.error ? { error: c.error } : {}),
  };
}

/** Discord's locales for the app's other languages (Spanish has two: Spain and Latin America). */
const LOCALES = { de: 'de', 'es-ES': 'es', 'es-419': 'es', fr: 'fr' } as const;

/** The slash commands, for direct messages with the bot (context 1) of a bot added to a server (integration type 0). */
const COMMANDS = [
  { name: 'new', description: 'Start a fresh chat' },
  { name: 'stop', description: 'Stop what the agent is doing' },
  { name: 'help', description: 'What you can write here' },
].map((c) => ({
  ...c,
  description_localizations: Object.fromEntries(Object.entries(LOCALES).map(([locale, lang]) => [locale, serverTextIn(lang, c.description)])),
  type: 1,
  contexts: [1],
  integration_types: [0],
}));

/** Saves the bot token after Discord accepted it, registers the commands and connects. */
export async function setToken(person: string | null, token: unknown): Promise<DiscordStatus> {
  if (!discordAvailable()) throw new Error('Discord is off on this server (TASKDESK_DISCORD=off).');
  if (!isBotToken(token)) throw new Error('Paste the bot token: Bot › Reset Token in your application, then Copy.');
  const t = token.trim();
  const me = await call<{ id: string; username: string; bot?: boolean }>(t, 'GET', '/users/@me').catch((e: DiscordError) => {
    throw new Error(e.status === 401 ? 'Discord refused the token. Copy it again from Bot › Reset Token.' : e.message);
  });
  if (!me.bot) throw new Error('That is not a bot token. Copy the token from Bot › Reset Token.');
  if (botTaken(files, person, (c) => c.botUserId === me.id)) throw new Error('Someone else on this server connected this bot already. Make a bot of your own.');
  const app = await call<{ id: string }>(t, 'GET', '/applications/@me');
  await call(t, 'PUT', `/applications/${app.id}/commands`, COMMANDS).catch((e: Error) => console.error(`[discord] ${keyOf(person)}: commands: ${e.message}`));
  stop(person);
  files.setSecret(person, { token: t });
  files.write(person, { bot: me.username, botUserId: me.id, appId: app.id });
  void connect(person);
  await waitUp(person);
  return discordStatus(person);
}

/** A one-time code the person sends the bot in a direct message; that Discord user may write then. */
export function discordLink(person: string | null): DiscordStatus {
  const cfg = files.read(person);
  if (!cfg.bot || !files.secret(person)) throw new Error('Add the bot token first.');
  const { code, until } = linkCode(person, 'discord');
  // The bot's profile: Message opens the direct message (once the person shares a server with it).
  const link = cfg.botUserId ? `https://discord.com/users/${cfg.botUserId}` : undefined;
  return { ...discordStatus(person), code, until, ...(link ? { link } : {}) };
}

/** Who may write (Discord user ids, 17 to 20 digits); the person only. */
export function setDiscordAllow(person: string | null, ids: unknown): DiscordStatus {
  const list = (Array.isArray(ids) ? ids : [ids]).map((x) => String(x ?? '').trim());
  if (list.some((x) => !/^\d{17,20}$/.test(x))) throw new Error('Discord user ids are 17 to 20 digits (Settings › Advanced › Developer Mode, then your profile › Copy User ID).');
  // The place in a removed user's DM goes: what they write until they are allowed again must not run then.
  const cfg = files.read(person);
  const dms = Object.fromEntries(Object.entries(cfg.dms ?? {}).filter(([user]) => list.includes(user)));
  // The chat's reply address follows the list too: a user taken off it gets nothing more (scheduled runs included)
  // until an allowed user writes. Whose DM it is: `chatUser`, else (written before it) the DM cursor of that channel.
  const owner = cfg.chatUser ?? Object.entries(cfg.dms ?? {}).find(([, d]) => d.channel === cfg.chatId)?.[0];
  const keep = !!cfg.chatId && !!owner && list.includes(owner);
  files.write(person, { allow: [...new Set(list)], dms, ...(cfg.chatId && !keep ? { chatId: null, chatUser: null } : {}) });
  // A user added now gets their place at once, so their first message counts also when Dreamshift is away then.
  const sec = files.secret(person);
  if (sec && conns.get(keyOf(person))?.state === 'connected') queueCatchUp(person, sec.token);
  return discordStatus(person);
}

/** Forgets the token and who may write, and stops. */
export function discordUnlink(person: string | null): DiscordStatus {
  stop(person);
  dropCodes(person, 'discord');
  files.setSecret(person, null);
  files.write(person, { bot: null, botUserId: null, appId: null, allow: [], names: {}, dms: {}, chatId: null, chatUser: null });
  conns.delete(keyOf(person));
  return discordStatus(person);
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

// ---------- Gateway ----------

type User = { id: string; username?: string; global_name?: string | null; bot?: boolean };
type Attachment = { id: string; filename?: string; size?: number; url?: string; content_type?: string };
type Message = { id: string; channel_id: string; guild_id?: string; author: User; mentions?: User[]; content?: string; flags?: number; attachments?: Attachment[]; referenced_message?: { content?: string } | null; type?: number; timestamp: string };
type Interaction = { id: string; token: string; type: number; channel_id?: string; guild_id?: string; user?: User; member?: { user?: User }; data?: { name?: string; custom_id?: string }; message?: { id: string } };
type Frame = { op: number; d?: unknown; s?: number | null; t?: string | null };

/** Close codes after which a new connection cannot help: a wrong token, wrong intents. */
const FATAL: Record<number, string> = {
  4004: 'Discord refused the bot token. Add it again.',
  4010: 'Discord refused the connection (invalid shard).',
  4011: 'The bot is in too many servers for one connection. In the developer portal, turn off Public Bot and remove it from servers you do not use.',
  4012: 'Discord refused the gateway version.',
  4013: 'Discord refused the gateway intents.',
  4014: 'Discord refused the gateway intents.',
};

async function connect(person: string | null) {
  const key = keyOf(person);
  const sec = files.secret(person);
  if (!sec) return;
  const conn: Conn = { state: 'connecting', stop: false };
  conns.set(key, conn);
  let tries = 0;
  // A session to resume after a dropped line (events in between come then, nothing is lost).
  let session: { id: string; url: string; seq: number | null } | null = null;
  // Member counts of the servers the bot is in (GUILD_CREATE), to tell a small private server from a busy one.
  const servers = new Map<string, number>();
  while (!conn.stop) {
    let fatal: string | undefined;
    try {
      await new Promise<void>((resolve) => {
        const ws = new WebSocket(`${session?.url ?? GATEWAY()}/?v=10&encoding=json`);
        conn.ws = ws;
        let beat: NodeJS.Timeout | undefined;
        let firstBeat: NodeJS.Timeout | undefined;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(firstBeat);
          clearInterval(beat);
          clearTimeout(hello);
          resolve();
        };
        // A dead line may never finish the close handshake (the kernel gives up after many minutes): go on without it.
        const drop = () => {
          ws.close(4000);
          setTimeout(finish, 5000).unref();
        };
        // No Hello within 30 s: this connection will not work.
        const hello = setTimeout(drop, 30_000);
        let acked = true;
        let seq: number | null = session?.seq ?? null;
        const send = (f: Frame) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(f));
        const heartbeat = () => {
          // No answer to the last beat: the line is dead (a zombie connection), so a new one resumes.
          if (!acked) return drop();
          acked = false;
          send({ op: 1, d: seq });
        };
        ws.onmessage = (m) => {
          if (conn.stop) return void ws.close(1000);
          let f: Frame;
          try {
            f = JSON.parse(String(m.data)) as Frame;
          } catch {
            return;
          }
          if (typeof f.s === 'number') {
            seq = f.s;
            if (session) session.seq = f.s;
          }
          if (f.op === 10) {
            clearTimeout(hello);
            const every = (f.d as { heartbeat_interval: number }).heartbeat_interval;
            clearTimeout(firstBeat);
            clearInterval(beat);
            firstBeat = setTimeout(() => {
              heartbeat();
              beat = setInterval(heartbeat, every);
            }, Math.floor(every * Math.random()));
            if (session) send({ op: 6, d: { token: sec.token, session_id: session.id, seq: session.seq } });
            else send({ op: 2, d: { token: sec.token, intents: INTENTS, properties: { os: 'linux', browser: 'taskdesk', device: 'taskdesk' } } });
          } else if (f.op === 11) acked = true;
          else if (f.op === 1) send({ op: 1, d: seq });
          else if (f.op === 7) ws.close(4000);
          else if (f.op === 9) {
            // A session Discord no longer resumes: identify afresh.
            if (!f.d) session = null;
            ws.close(4000);
          } else if (f.op === 0) {
            if (f.t === 'READY') {
              const d = f.d as { session_id: string; resume_gateway_url: string; user: User };
              session = { id: d.session_id, url: d.resume_gateway_url, seq };
              conn.state = 'connected';
              conn.error = undefined;
              tries = 0;
              if (d.user?.username && d.user.username !== files.read(person).bot) files.write(person, { bot: d.user.username });
              console.log(`[discord] ${key}: connected as @${d.user?.username}`);
              // A new session replays nothing: what came since the last one is fetched, before any message of this one.
              queueCatchUp(person, sec.token);
            } else if (f.t === 'RESUMED') {
              conn.state = 'connected';
              conn.error = undefined;
              tries = 0;
            } else if (f.t === 'GUILD_CREATE' || f.t === 'GUILD_UPDATE') {
              const g = f.d as { id: string; member_count?: number; approximate_member_count?: number };
              const n = g.member_count ?? g.approximate_member_count;
              if (typeof n === 'number') servers.set(g.id, n);
            } else if (f.t === 'GUILD_DELETE') {
              servers.delete((f.d as { id: string }).id);
            } else if (f.t === 'MESSAGE_CREATE') {
              const msg = f.d as Message;
              const fail = (e: unknown) => console.error(`[discord] ${key}: ${(e as Error).message}`);
              if (msg.guild_id) {
                // A server message: only one to the bot (a mention, or in a small private server) gets the pointer to the DM.
                if (msg.author?.bot) return;
                const bot = files.read(person).botUserId;
                const toBot = (msg.mentions ?? []).some((u) => u.id === bot) || (servers.get(msg.guild_id) ?? Infinity) <= SMALL_SERVER;
                if (toBot) void pointToDm(person, sec.token, msg.author).catch(fail);
                return;
              }
              void inOrder(`discord:${key}`, () => onMessage(person, sec.token, msg)).catch(fail);
            } else if (f.t === 'INTERACTION_CREATE') {
              // Discord wants the answer within 3 s: answered at once, only the work behind it waits its turn.
              void onInteraction(person, sec.token, f.d as Interaction).catch((e) => console.error(`[discord] ${key}: ${(e as Error).message}`));
            }
          }
        };
        ws.onclose = (e) => {
          if (done) return;
          fatal = FATAL[e.code];
          // 4007 (wrong seq), 4009 (timed out): the session is gone, identify afresh.
          if (e.code === 4007 || e.code === 4009 || e.code === 1000) session = null;
          finish();
        };
        ws.onerror = () => {
          // onclose follows and reconnects
        };
      });
    } catch (e) {
      console.error(`[discord] ${key}: ${(e as Error).message}`);
    }
    if (conn.stop) break;
    if (fatal) {
      conn.state = 'error';
      conn.error = fatal;
      console.error(`[discord] ${key}: ${fatal}`);
      return;
    }
    conn.state = 'connecting';
    tries++;
    await new Promise((r) => setTimeout(r, Math.min(60_000, 1000 * 2 ** Math.min(tries, 6))));
  }
  conn.state = 'off';
}

function allowed(person: string | null, user: User | undefined, text: string): 'yes' | 'joined' | 'no' {
  if (!user || user.bot) return 'no';
  const cfg = files.read(person);
  if (user.id === cfg.botUserId) return 'no';
  if (cfg.allow.includes(user.id)) return 'yes';
  if (claimCode('discord', person, text)) {
    files.write(person, { allow: [...cfg.allow, user.id], names: { ...cfg.names, [user.id]: user.global_name || user.username || '' } });
    return 'joined';
  }
  return 'no';
}

/** "new", "stop", "help" as a plain message: the core's commands. */
const asCommand = (t: string) => (/^\/?(new|neu|stop|help|start)$/i.test(t.trim()) ? `/${t.trim().replace(/^\//, '').toLowerCase()}` : t);

/** An allowed person wrote to the bot in a server: the bot answers only in a DM, so it opens one and says so there. */
async function pointToDm(person: string | null, token: string, user: User | undefined) {
  if (!user || allowed(person, user, '') !== 'yes') return;
  const last = hinted.get(user.id) ?? 0;
  if (Date.now() - last < 10 * 60_000) return;
  hinted.set(user.id, Date.now());
  const dm = await call<{ id: string }>(token, 'POST', '/users/@me/channels', { recipient_id: user.id });
  if (files.read(person).chatId !== dm.id || files.read(person).chatUser !== user.id) files.write(person, { chatId: dm.id, chatUser: user.id });
  await call(token, 'POST', `/channels/${dm.id}/messages`, { content: 'I answer only here, in this direct message. Write to me here; /help shows the commands.' });
}

/** Ids of the messages handled, so one that comes live while `catchUp` fetches it runs once. */
const handled = new Set<string>();

async function onMessage(person: string | null, token: string, msg: Message) {
  // Direct messages only (server messages are handled before the queue), from people (not bots, not the bot itself), normal messages and replies.
  if (msg.guild_id || msg.author?.bot || (msg.type !== undefined && msg.type !== 0 && msg.type !== 19)) return;
  const cfg = files.read(person);
  const text = fromDiscord(msg.content ?? '', cfg.names).trim();
  const who = allowed(person, msg.author, text);
  if (who === 'no') {
    console.log(`[discord] ${keyOf(person)}: ignored a message from a user not on the allowlist`);
    return;
  }
  if (handled.has(msg.id)) return;
  handled.add(msg.id);
  if (handled.size > 2000) handled.delete(handled.values().next().value!);
  // Before the message runs: after a crash in the middle it does not run a second time.
  keepPlace(person, msg.author.id, msg.channel_id, msg.id);
  if (cfg.chatId !== msg.channel_id || cfg.chatUser !== msg.author.id) files.write(person, { chatId: msg.channel_id, chatUser: msg.author.id });
  if (who === 'joined') return say(person, ownWords(person, 'Linked. This chat is your Dreamshift agent now. Write to start. /help shows the commands.'), [], { via: discordChannel });
  let audio: Buffer | undefined;
  const got: string[] = [];
  // A file that cannot be loaded never takes the message and its text with it.
  let lost = false;
  for (const a of msg.attachments ?? []) {
    try {
      if ((a.size ?? 0) > 100_000_000) throw new Error('over 100 MB');
      // Attachments are on Discord's CDN only; anything else is not fetched.
      if (!a.url || (!/^https:\/\/(cdn|media)\.discordapp\.(com|net)\//.test(a.url) && !process.env.TASKDESK_DISCORD_API)) throw new Error("not on Discord's CDN");
      const r = await fetch(a.url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (!audio && (msg.flags ?? 0) & VOICE_FLAG) audio = buf;
      else got.push(saveFile(buf, a.filename ?? `discord-${a.id}`, 'dc', person));
    } catch (e) {
      console.error(`[discord] ${keyOf(person)}: a file did not load: ${(e as Error).message}`);
      lost = true;
    }
  }
  if (lost) void say(person, ownWords(person, '⚠️ Dreamshift could not load a file from your message (files up to 100 MB).'), [], { via: discordChannel });
  await inbound(person, 'discord', {
    text: asCommand(text),
    audio,
    files: got,
    native: { channel: msg.channel_id, id: msg.id },
    ...(msg.referenced_message?.content ? { quoted: fromDiscord(msg.referenced_message.content, cfg.names) } : {}),
  });
}

// ---------- messages sent while Dreamshift was away ----------

/** A missed message older than this does not run. */
const MISSED_MAX = 24 * 3_600_000;

/** Keeps the last message handled in an allowed user's DM; never goes back (Discord's ids grow with time). */
function keepPlace(person: string | null, user: string, channel: string, last: string) {
  const { allow, dms = {} } = files.read(person);
  if (!allow.includes(user) || BigInt(last) <= BigInt(dms[user]?.last ?? -1)) return;
  files.write(person, { dms: { ...dms, [user]: { channel, last } } });
}

const queueCatchUp = (person: string | null, token: string) =>
  void inOrder(`discord:${keyOf(person)}`, () => catchUp(person, token)).catch((e) => console.error(`[discord] ${keyOf(person)}: ${(e as Error).message}`));

/** Runs what the allowed users wrote since the last message handled in their DM, all in the order they were sent
 *  (every user writes to the same chat). */
async function catchUp(person: string | null, token: string) {
  const fail = (e: unknown) => console.error(`[discord] ${keyOf(person)}: missed messages: ${(e as Error).message}`);
  const missed: { user: string; msg: Message }[] = [];
  for (const user of files.read(person).allow) await fetchMissed(person, token, user, (msg) => missed.push({ user, msg })).catch(fail);
  missed.sort((a, b) => (BigInt(a.msg.id) < BigInt(b.msg.id) ? -1 : 1));
  const told = new Set<string>();
  for (const { user, msg } of missed) {
    keepPlace(person, user, msg.channel_id, msg.id);
    if (Date.now() - Date.parse(msg.timestamp) <= MISSED_MAX) await onMessage(person, token, msg).catch(fail);
    else if (msg.author.id === user && !told.has(user)) {
      told.add(user);
      const content = ownWords(person, 'Dreamshift was away. Your messages from more than 24 hours ago did not run: send them again if you still need them.');
      await call(token, 'POST', `/channels/${msg.channel_id}/messages`, { content }).catch(fail);
    }
  }
}

/** The messages in the user's DM after their place. Without a place (linked before Dreamshift kept one, or just added)
 *  there are none: the place starts at the newest one. */
async function fetchMissed(person: string | null, token: string, user: string, add: (msg: Message) => void) {
  const dm = files.read(person).dms?.[user];
  if (!dm) {
    const d = await call<{ id: string; last_message_id?: string | null }>(token, 'POST', '/users/@me/channels', { recipient_id: user });
    return keepPlace(person, user, d.id, d.last_message_id ?? '0');
  }
  for (let after = dm.last; ; ) {
    // At most 100, newest first.
    const page = await call<Message[]>(token, 'GET', `/channels/${dm.channel}/messages?after=${after}&limit=100`);
    page.forEach(add);
    if (page.length < 100) return;
    after = page[0].id;
  }
}

async function onInteraction(person: string | null, token: string, it: Interaction) {
  const user = it.user ?? it.member?.user;
  const reply = (body: unknown) => call(token, 'POST', `/interactions/${it.id}/${it.token}/callback`, body).catch((e: Error) => console.error(`[discord] ${keyOf(person)}: ${e.message}`));
  if (it.guild_id || allowed(person, user, '') !== 'yes') {
    // Discord shows "This interaction failed" without an answer: say it plainly, only to that user.
    const mine = allowed(person, user, '') === 'yes';
    await reply({ type: 4, data: { content: mine ? 'I answer only in a direct message: I opened one for you.' : 'This bot answers only its owner, in a direct message.', flags: 64 } });
    if (mine) await pointToDm(person, token, user).catch((e: Error) => console.error(`[discord] ${keyOf(person)}: ${e.message}`));
    return;
  }
  if (it.channel_id && (files.read(person).chatId !== it.channel_id || files.read(person).chatUser !== user?.id)) files.write(person, { chatId: it.channel_id, chatUser: user?.id ?? null });
  if (it.type === 2 && it.data?.name) {
    // The command shows as the person's line; the answer comes as a normal message.
    await reply({ type: 4, data: { content: `/${it.data.name}` } });
    const name = it.data.name;
    return inOrder(`discord:${keyOf(person)}`, () => inbound(person, 'discord', { text: asCommand(name) }));
  }
  if (it.type === 3) {
    // "<card id>:<n>": the card the buttons belong to, so a button of an old card picks nothing.
    const pick = /^(?:([\w-]{1,40}):)?(\d{1,2})$/.exec(it.data?.custom_id ?? '');
    if (!pick) return void reply({ type: 6 });
    // The buttons go once a choice is taken: the message keeps its text.
    await reply({ type: 7, data: { components: [] } });
    return inOrder(`discord:${keyOf(person)}`, () => inbound(person, 'discord', { text: pick[2], pick: true, ...(pick[1] ? { card: pick[1] } : {}) }));
  }
}

// ---------- the adapter ----------

/** Buttons in rows of five (Discord's limit), at most five rows. */
function buttons(choices: { label: string }[], card?: string) {
  const all = choices.slice(0, 25).map((c, n) => ({ type: 2, style: 2, custom_id: card ? `${card}:${n + 1}` : String(n + 1), label: clip(`${n + 1}. ${c.label}`, 80) }));
  const rows = [];
  for (let i = 0; i < all.length; i += 5) rows.push({ type: 1, components: all.slice(i, i + 5) });
  return rows;
}

export const discordChannel: Channel = {
  id: 'discord',
  label: 'Discord',
  available: discordAvailable,
  // Live only with someone to write to: a linked user and the direct message they opened.
  live: (person) => conns.get(keyOf(person))?.state === 'connected' && isLinked(person) && !!files.read(person).chatId,
  linked: isLinked,
  format: toDiscord,
  // Below Discord's 2000: a table becomes a code block (a few characters more).
  maxLen: 1900,
  buttons: true,
  async send(person, msg) {
    const sec = files.secret(person);
    const chat = files.read(person).chatId;
    if (!sec || !chat) return;
    for (const [i, part] of msg.parts.entries()) {
      const last = i === msg.parts.length - 1;
      const body: Record<string, unknown> = { content: part, allowed_mentions: { parse: [] } };
      if (last && msg.choices?.length) body.components = buttons(msg.choices, msg.card);
      const q = msg.quote as { channel: string; id: string } | undefined;
      if (i === 0 && q?.id && q.channel === chat) body.message_reference = { message_id: q.id, fail_if_not_exists: false };
      await call(sec.token, 'POST', `/channels/${chat}/messages`, body);
    }
    // Files: up to ten per message, each only from the places Dreamshift serves media from and that this person may see,
    // read once now (readMediaFor), so a file swapped for a link while a batch uploads cannot go out instead.
    const ok = msg.media.flatMap((f) => {
      const data = readMediaFor(person, f, MEDIA_MAX);
      return data ? [{ f, data }] : [];
    });
    for (let i = 0; i < ok.length; i += 10) {
      const form = new FormData();
      const batch = ok.slice(i, i + 10);
      form.set('payload_json', JSON.stringify({ attachments: batch.map(({ f }, n) => ({ id: n, filename: path.basename(f) })), allowed_mentions: { parse: [] } }));
      batch.forEach(({ f, data }, n) => form.set(`files[${n}]`, new Blob([data]), path.basename(f)));
      await call(sec.token, 'POST', `/channels/${chat}/messages`, form);
    }
  },
  typing(person) {
    const sec = files.secret(person);
    const chat = files.read(person).chatId;
    if (sec && chat) void call(sec.token, 'POST', `/channels/${chat}/typing`).catch(() => {});
  },
  async react(person, native, emoji) {
    const sec = files.secret(person);
    const n = native as { channel: string; id: string } | undefined;
    if (!sec || !n) throw new Error('Discord is not connected');
    if (!emoji) return;
    await call(sec.token, 'PUT', `/channels/${n.channel}/messages/${n.id}/reactions/${encodeURIComponent(emoji)}/@me`).catch((e: DiscordError) => {
      // An emoji Discord does not know (10014): skipped.
      if (e.code !== 10014) throw e;
    });
  },
};
registerChannel(discordChannel);

export function startDiscord() {
  if (!discordAvailable()) return;
  // On a shared server only the people it still has (a person taken off keeps their files, not their bot).
  for (const k of files.people()) {
    const p = personOfKey(k);
    if (p === null || !isMultiplayer() || getPerson(p)) void connect(p);
  }
}

addChannelApi('discord', {
  available: discordAvailable,
  status: discordStatus,
  setup: (person, body) => setToken(person, body.token),
  link: discordLink,
  allow: setDiscordAllow,
  unlink: discordUnlink,
});
