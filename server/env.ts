// Environment for agent sessions and terminals: the user's PATH, without variables of a parent Claude session
// and without the service's secrets (server mode: TASKDESK_SECRET_*, TASKDESK_ACCOUNT_*, CLAUDE_CODE_OAUTH_TOKEN).
// Nor the service's own unix sockets (TASKDESK_SOCKET, TASKDESK_ADMIN_SOCKET): a test instance an agent starts must
// never bind them (it once took the live sockets over, and the network node's serve answered 502 until a restart).
// Each of these goes under both names, TASKDESK_* and DREAMSHIFT_* (the product is being renamed): what is left gets
// both too, with `extra` winning (kit/lib/envalias.cjs), so a session's own scripts may read either.
// Nor the service's NODE_ENV (a server's systemd unit sets production) and the npm_* variables of a start through
// pnpm or npm (#6209): in an agent's project `npm ci` then skipped devDependencies and a leaked npm_config_prefix broke
// nvm. A session that needs one gets it through `extra` (a dev server's own NODE_ENV, devservers.ts).
import os from 'node:os';
import path from 'node:path';
import { mirrorEnv } from '../kit/lib/envalias.cjs';
import { isServer } from './mode.ts';
import { homeData } from './datahome.ts';

const DROP = /^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_AGENT_SDK_|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_AUTOCOMPACT|CLAUDE_PREVIEW|ANTHROPIC_BASE_URL|MCP_|USE_LOCAL_OAUTH|USE_STAGING_OAUTH|AI_AGENT|DISABLE_MICROCOMPACT|DISABLE_AUTOUPDATER|API_TIMEOUT_MS|BAGGAGE|(?:TASKDESK|DREAMSHIFT)_SECRET_|(?:TASKDESK|DREAMSHIFT)_ACCOUNT_|(?:TASKDESK|DREAMSHIFT)_(?:ADMIN_)?SOCKET$|(?:TASKDESK|DREAMSHIFT)_(?:APNS|FCM)_KEY$|NODE_ENV$|npm_)/i;

/** Dreamshift's own tools on this computer (the GitHub CLI the welcome tour installs, installer.ts; the Mac's Touch ID
 *  helpers): on the PATH of every session, terminal and command through cleanEnv. `TASKDESK_TOOLS` for a test instance. */
export const TOOLS_DIR = () => process.env.TASKDESK_TOOLS || `${homeData()}/bin`;

/** The system folders a server's PATH puts first. */
const SERVER_SYSTEM_BINS = ['/usr/local/bin', '/usr/bin', '/bin'];

/** The folder of the Node that runs this service, when it is not one of the system folders (#3429). Dreamshift's own
 *  `.ts` launchers (codexas.ts, codexlocal.ts: `#!/usr/bin/env node`) must find this Node, not an older one or one
 *  without TypeScript support in /usr/bin. A server set up with install-server.sh runs /usr/bin/node: nothing changes. */
export function serviceNodeDir(execPath = process.execPath): string[] {
  const dir = path.dirname(execPath);
  return SERVER_SYSTEM_BINS.includes(dir) ? [] : [dir];
}

export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !DROP.test(k)) env[k] = v;
  if (process.platform === 'win32') {
    // Windows hands its folders out under `Path`, and the code reads `PATH` (a child that gets both names gets the
    // first one in the block only, so the second would be dead weight). `;` is the separator here, and the folders a
    // Mac or a server puts in front of a session's PATH do not exist on Windows — only Dreamshift's own tools (the
    // pinned gh) and the machine's own PATH, tools first.
    const own = env.PATH ?? env.Path ?? '';
    delete env.Path;
    env.PATH = [TOOLS_DIR(), own].filter(Boolean).join(';');
    return bothNames(env, extra);
  }
  const home = os.homedir();
  env.PATH = isServer()
    ? [`${home}/.local/bin`, ...serviceNodeDir(), ...SERVER_SYSTEM_BINS, env.PATH ?? ''].filter(Boolean).join(':')
    : // Dreamshift's own tools (the pinned gh) last: only a fallback when the person has none of their own.
      [`${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin', env.PATH ?? '/usr/bin:/bin', TOOLS_DIR()].join(':');
  return bothNames(env, extra);
}

/** TASKDESK_* and DREAMSHIFT_* with the same values; a variable `extra` sets wins under both of its names. */
export function bothNames(env: Record<string, string>, extra: Record<string, string> = {}): Record<string, string> {
  const out = { ...env, ...extra };
  for (const [k, v] of Object.entries(extra)) {
    const twin = k.startsWith('TASKDESK_') ? `DREAMSHIFT_${k.slice(9)}` : k.startsWith('DREAMSHIFT_') ? `TASKDESK_${k.slice(11)}` : null;
    if (twin && !(twin in extra)) out[twin] = v;
  }
  mirrorEnv(out);
  return out;
}

/**
 * When Claude Code compacts a session: at about this many tokens of context (the window minus a small buffer). 400k is
 * Claude Code's own default from 2.1.334 on (Anthropic's choice of quality against cost); versions before it use the
 * whole 1M window of the 1M models, so long tasks ran with up to 970k tokens of context,
 * and every turn read all of it again (in Nov 2026, 43 % of the cost came from calls above 400k). The env variable
 * (not the setting) also holds for a resumed session that is already larger. `TASKDESK_COMPACT_WINDOW`: another
 * size; `0` or `off`: Claude Code's own default.
 */
export const COMPACT_WINDOW = 400_000;
export function compactWindow(v = process.env.TASKDESK_COMPACT_WINDOW): number | null {
  const t = v?.trim().toLowerCase();
  if (!t) return COMPACT_WINDOW;
  if (t === '0' || t === 'off') return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 50_000 ? Math.round(n) : COMPACT_WINDOW;
}
export const compactEnv = (v?: string): Record<string, string> => {
  const w = compactWindow(v);
  return w ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(w) } : {};
};
/** The WhatsApp chat's window (whatsapp.ts): smaller, since its whole chat is in its log (chatlog.ts) and a new chat
 *  day starts a new session; a long booking or browser session still fits without a compaction in the middle. */
export const CHAT_WINDOW = 300_000;
/** The large window a person can turn on for one task (Task.contextWindow, ⇧K): the model's full 1M context. */
export const FULL_WINDOW = 1_000_000;
/** A task's compaction: its own window when the person set one, else the default (compactEnv). */
export const taskCompactEnv = (own?: number | null, v?: string): Record<string, string> =>
  own && own >= 50_000 ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(Math.round(own)) } : compactEnv(v);
