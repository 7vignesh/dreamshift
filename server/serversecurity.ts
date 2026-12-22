// The security hardening of a server (server mode), asked for in the app or by the setup session (the setup item
// `security`, joinhandover.ts), done by root. The service runs as the unprivileged user `taskdesk` and never gets
// root, so it works like the server updates (serverupdate.ts): the two sides talk through files only.
//
// - the request, written here into <data>/security/request (the service's own folder): one plain word, `check`,
//   `apply`, `apply-close-ssh` or `undo`. A path unit (deploy/taskdesk-security.path) starts
//   deploy/taskdesk-security.service, which runs scripts/server/secure.sh --from-request as root; it reads the word,
//   checks it against its own list and deletes the file.
// - the state, written by secure.sh into /var/lib/taskdesk-security/status.json (root-owned, readable here): what
//   runs, what the last run did, the firewall, automatic updates, fail2ban, how SSH is reached, and every port that
//   listens with whether the internet reaches it (scripts/server/secure.mjs `audit`).
//
// secure.sh never locks the person out: it closes public SSH only on a Dreamshift network server and only when the
// private way in works there (the network's node up with TCP 22 served to 127.0.0.1:22 and sshd listening), keeps a
// backup of the firewall rules taken right before, and a timer restores that backup and opens public SSH again after
// 10 minutes unless a real SSH login over the network (127.0.0.1/::1 through its node, sshd's journal) came in since,
// or the person confirmed they got in (`confirm`). `undo` opens public SSH again at any time.
//
// Who: an admin. Closing public SSH, `undo` and `confirm` are the person's own clicks: an agent that asks for one only
// puts a card up (`proposeSecurity`, proposal kind `security`), which Dreamshift applies on the person's click.
// On a single-user server the agents run as the service's own Linux user and could write the request file themselves,
// so root takes these three from it only on a server with several people (secure.sh, TASKDESK_SECURITY_TRUST_PERSON
// from install-server.sh, like Server Security's broker). There the person runs them as root over SSH
// (`personActionsInApp`, `byHand`), and the card says how instead of offering a button.
import fs from 'node:fs';
import path from 'node:path';
import { isMultiplayer } from './people.ts';
import { DATA_DIR, addEvent, getEvents } from './store.ts';

export const SECURITY_STATUS = process.env.TASKDESK_SECURITY_STATUS ?? '/var/lib/taskdesk-security/status.json';
export const SECURITY_DIR = path.join(DATA_DIR, 'security');

export const SECURITY_ACTIONS = ['check', 'apply', 'apply-close-ssh', 'undo', 'confirm'] as const;
/** Only the person's own click asks for these (an agent gets a card for them). */
export const PERSON_ONLY: readonly SecurityAction[] = ['apply-close-ssh', 'undo', 'confirm'];
export type SecurityAction = (typeof SECURITY_ACTIONS)[number];
/** Root takes the person-only words from the app only where the agents cannot write the request file: a server with
 *  several people (each person's agents run as their own td-* user). On a single-user server they share the service's
 *  user, so the person runs them by hand (`byHand`). */
export const personActionsInApp = (multiplayer = isMultiplayer()): boolean => multiplayer;
/** The command the person runs as root in an SSH session of their own. Pure. */
export const byHand = (action: SecurityAction): string => `sudo /opt/taskdesk-deploy/scripts/server/secure.sh ${action}`;
/** Why the app does not do it here, with the command. Pure. */
export const byHandNote = (action: SecurityAction): string =>
  `On a server for one person the agents run as Dreamshift's own Linux user, so only you change SSH, as root in an SSH session of your own: ${byHand(action)}`;
type RunState = 'running' | 'done' | 'failed' | 'reverted';
const RUN_STATES: RunState[] = ['running', 'done', 'failed', 'reverted'];

export type PortRow = { proto: 'tcp' | 'udp'; port: number; addr: string; exposure: 'open' | 'blocked' | 'private'; what?: string };
export type ServerSecurity = {
  /** The root side is set up on this server (install-server.sh has run since it existed). */
  installed: boolean;
  state?: RunState;
  action?: SecurityAction;
  /** When the last run started or ended, ms. */
  at?: number;
  message?: string;
  network?: 'mesh' | 'none';
  firewall?: boolean;
  updates?: boolean;
  fail2ban?: boolean;
  /** How SSH is reached: from the internet (key only), only over the Dreamshift network, or not at all. */
  ssh?: 'public' | 'private' | 'none';
  /** Public SSH comes back by itself then (ms), unless the check after closing it passed. */
  revertAt?: number;
  /** The run hardened this server at least once. */
  hardened?: boolean;
  ports?: PortRow[];
  /** A request waits to be picked up. */
  pending?: SecurityAction;
};

const isAction = (v: unknown): v is SecurityAction => SECURITY_ACTIONS.includes(v as SecurityAction);

/** The status file as secure.sh writes it; anything odd in it is left out, never trusted as is. Pure. */
export function parseSecurity(text: string | null): ServerSecurity {
  if (text === null) return { installed: false };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { installed: true };
  }
  const str = (v: unknown, max = 600) => (typeof v === 'string' && v ? v.slice(0, max) : undefined);
  const ms = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v * (v < 1e12 ? 1000 : 1) : undefined);
  const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
  const out: ServerSecurity = { installed: true };
  if (RUN_STATES.includes(raw.state as RunState)) out.state = raw.state as RunState;
  if (isAction(raw.action)) out.action = raw.action;
  const at = ms(raw.at);
  if (at) out.at = at;
  const message = str(raw.message);
  if (message) out.message = message;
  if (raw.network === 'mesh' || raw.network === 'none') out.network = raw.network;
  for (const k of ['firewall', 'updates', 'fail2ban', 'hardened'] as const) {
    const b = bool(raw[k]);
    if (b !== undefined) out[k] = b;
  }
  if (raw.ssh === 'public' || raw.ssh === 'private' || raw.ssh === 'none') out.ssh = raw.ssh;
  const revert = ms(raw.revertAt);
  if (revert) out.revertAt = revert;
  if (Array.isArray(raw.ports)) {
    out.ports = raw.ports
      .slice(0, 200)
      .map((p) => p as Record<string, unknown>)
      .filter((p) => p && (p.proto === 'tcp' || p.proto === 'udp') && Number.isInteger(p.port) && (p.port as number) > 0 && (p.port as number) < 65536 && ['open', 'blocked', 'private'].includes(p.exposure as string))
      .map((p) => ({ proto: p.proto as 'tcp' | 'udp', port: p.port as number, addr: str(p.addr, 64) ?? '*', exposure: p.exposure as PortRow['exposure'], ...(str(p.what, 64) ? { what: str(p.what, 64) } : {}) }));
  }
  return out;
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function serverSecurity(dir = SECURITY_DIR, status = SECURITY_STATUS): ServerSecurity {
  const s = parseSecurity(readText(status));
  const pending = readText(path.join(dir, 'request'))?.trim();
  if (isAction(pending)) s.pending = pending;
  return s;
}

/** A request body → the word for the root side, or an error text. `closeSsh` only with apply. Pure. */
export function securityRequest(body: Record<string, unknown>): SecurityAction | string {
  const a = body.action;
  if (a !== 'check' && a !== 'apply' && a !== 'undo' && a !== 'confirm') return 'action must be check, apply, undo or confirm';
  if (body.closeSsh !== undefined && typeof body.closeSsh !== 'boolean') return 'closeSsh must be true or false';
  if (body.closeSsh === true && a !== 'apply') return 'closeSsh goes with apply only';
  return a === 'apply' && body.closeSsh === true ? 'apply-close-ssh' : a;
}

/** Leaves the request for the root side (the path unit starts it at once). */
export function requestSecurity(action: SecurityAction, dir = SECURITY_DIR): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  const tmp = path.join(dir, `.request.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${action}\n`, { mode: 0o640 });
  fs.renameSync(tmp, path.join(dir, 'request'));
}

/** The setup item `security`: done once a run hardened this server and nothing reaches it from outside that should not. */
export function securityDone(s: ServerSecurity): boolean {
  return !!s.hardened && s.firewall === true && s.updates === true;
}

const ASK: Record<string, { question: string; context: string; yes: string }> = {
  'apply-close-ssh': {
    question: 'Harden the server and close public SSH?',
    context: 'Firewall, automatic security updates, SSH keys only, and SSH only over the Dreamshift network. Dreamshift checks first that SSH over the network works, and opens public SSH again by itself after 10 minutes unless you log in over it (or confirm here) in that time.',
    yes: 'Harden and close public SSH',
  },
  undo: { question: 'Open public SSH again?', context: 'SSH from the internet with keys only and fail2ban, as before closing it.', yes: 'Open public SSH' },
  confirm: { question: 'You got in over the Dreamshift network: keep public SSH closed?', context: 'Stops the timer that would open public SSH again.', yes: 'Keep it closed' },
};

/** The card for a person-only action: with the button where root takes it from the app, else with the command to run
 *  over SSH and "Done" (a single-user server). Pure. */
export function securityCard(action: SecurityAction, inApp: boolean): { question: string; context: string; options: { label: string; reply: string }[] } | null {
  const ask = ASK[action];
  if (!ask) return null;
  if (inApp) return { question: ask.question, context: ask.context, options: [{ label: ask.yes, reply: 'security-yes' }, { label: 'Not now', reply: 'security-no' }] };
  return {
    question: ask.question,
    context: `${ask.context.replace(' (or confirm here)', ` (or run \`secure.sh confirm\`)`)}\n\nOn a server for one person the agents run as Dreamshift's own Linux user, so only you change SSH: run this as root in an SSH session of your own, then choose Done.\n\n\`${byHand(action)}\``,
    options: [{ label: 'Done', reply: 'security-done' }, { label: 'Not now', reply: 'security-no' }],
  };
}

/** An agent asked for a person-only action: one card in its task, applied on the person's click (routes/tasks.ts). */
export function proposeSecurity(taskId: string, action: SecurityAction, inApp = personActionsInApp()): string {
  const card = securityCard(action, inApp);
  if (!card) return 'Not a person-only action.';
  const open = getEvents(taskId).some((e) => e.kind === 'ask' && !e.answered && !e.closed && e.proposal?.kind === 'security');
  if (open) return 'Not asked again: a card about the server security is still open. Wait for the person.';
  addEvent(taskId, {
    kind: 'ask',
    question: card.question,
    context: card.context,
    options: card.options,
    links: [],
    commands: [],
    proposal: { kind: 'security', action: action as 'apply-close-ssh' | 'undo' | 'confirm' },
  });
  if (!inApp) return `Only the person does this, as root over SSH (\`${byHand(action)}\`): Dreamshift put a card with that command up in this chat. Do not ask again; Dreamshift tells you when they ran it.`;
  return 'Only the person decides this: Dreamshift put a card up for it in this chat. Do not ask again; Dreamshift tells you the answer.';
}
