// The sign-ins right after the move from the person's computer (routes/joinhandover.ts): Claude Code and GitHub work on
// the server at once, without the person hunting for them. The moved setup session cannot run its agent before a
// Claude account is there, so Dreamshift itself starts both sign-ins and puts ONE card into the session:
//
//   Claude  the shared server's own account flow (`claude setup-token`, startAddAccount in accounts.ts) for the account
//           the computer was signed in with: the person opens the link (they are signed in on claude.ai in their own
//           browser: one Authorize click) and pastes the code it shows into the card's text field. The code goes to
//           the flow, never to an agent; once the account is in, the session goes on (resumeOnServerAccount).
//   GitHub  Dreamshift's GitHub App login as the person (`taskdesk github login`, a device code) in a terminal of the
//           task: the card shows the one-time code and github.com/login/device; it finishes by itself on Authorize.
//
// Not copied from the computer: Claude Code's own login and the GitHub App login both rotate their refresh tokens
// (two machines that renew one login sign each other out), and a plain GitHub CLI token would reach every repository,
// which Dreamshift does not allow (kit/lib/github.mjs `onlyAppLogin` signs it out on the server within 30 minutes).
// Long-lived setup-token accounts of the computer move without a click (adoptMovedAccount in accounts.ts).
import { byAgent, type Ctx } from './ctx.ts';
import { getPerson } from './people.ts';
import { personHome } from './authz.ts';
import { addAccountCode, startAddAccount } from './accounts.ts';
import { getSetupFlow } from './tokenstore.ts';
import { openTerminal, plainTail, terminalBuffer } from './terminal.ts';
import { forgetGithubLogin, ghLoginCommand } from './github.ts';
import { addEvent, broadcast, getEvents, getTask, patchEvent, type ChatEvent, type Link, type MovedSignIn } from './store.ts';
import { activity } from './activity.ts';

type AskEv = Extract<ChatEvent, { kind: 'ask' }>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** How long the move waits for Claude's link and GitHub's code before it puts the card up without them. */
const waitMs = () => Number(process.env.TASKDESK_SIGNIN_WAIT_MS) || 20_000;
const CODE = /^[A-Za-z0-9_#.~-]{8,1024}$/;

/** How the sign-ins start: the real flows; tests put fakes here (no `claude`, no terminal as a Linux user). */
type Deps = {
  claude: (ctx: Ctx, email: string) => Promise<{ id: string }>;
  github: (o: { cwd: string; taskId: string; onExit: (code: number) => void }) => { output: () => string };
};
const realDeps: Deps = {
  // The person's own private subscription: owned by them, shared with nobody (not the company default).
  claude: (ctx, email) => startAddAccount(ctx, { email }, { own: true }),
  github: (o) => {
    const id = openTerminal({ ...o, command: ghLoginCommand() });
    return { output: () => terminalBuffer(id) ?? '' };
  },
};
let deps = realDeps;
/** For tests. */
export const _setSignInDeps = (d: Partial<Deps> | null) => void (deps = d ? { ...realDeps, ...d } : realDeps);

/** GitHub's one-time code from `taskdesk github login`'s output. Pure. */
export function githubCodeOf(output: string): string | null {
  return /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(plainTail(output, 20_000))?.[1] ?? null;
}

/** The card: one question, the links, the GitHub code as a line to copy, and a text field for Claude's code. Pure. */
export function signInCard(o: { from: string; claude?: { url: string; email: string } | null; github?: { code: string } | null }): Omit<AskEv, 'id' | 'at' | 'kind'> & { kind: 'ask' } {
  const both = !!(o.claude && o.github);
  const links: Link[] = [];
  const steps: string[] = [];
  if (o.claude) {
    links.push({ label: 'Sign in to Claude', url: o.claude.url });
    steps.push(`**Claude** (${o.claude.email}): open **Sign in to Claude**, click Authorize (you are signed in on claude.ai already), then paste the code it shows into the field below.`);
  }
  if (o.github) {
    links.push({ label: 'Connect GitHub', url: 'https://github.com/login/device' });
    steps.push(`**GitHub**: open **Connect GitHub**, enter this code and click Authorize:\n\n\`${o.github.code}\``);
  }
  const what = both ? 'Claude and GitHub' : o.claude ? 'Claude' : 'GitHub';
  return {
    kind: 'ask',
    question: `Connect ${what} on your server`,
    context: [`Your logins stay on ${o.from}: a login shared by two machines signs one of them out. One click each here, then the setup goes on by itself.`, ...steps.map((s, i) => (both ? `${i + 1}. ${s}` : s))].join('\n\n'),
    options: [],
    links,
    commands: [],
    ...(o.claude ? { input: { placeholder: 'Paste the code from claude.ai' } } : {}),
    signIn: {
      ...(o.claude ? { claude: { flow: '', email: o.claude.email, state: 'open' as const } } : {}),
      ...(o.github ? { github: { code: o.github.code, state: 'open' as const } } : {}),
    },
  };
}

/** The card is done when every sign-in on it ended: answered (all worked) or closed with why. */
function settle(taskId: string, askId: string) {
  const ev = getEvents(taskId).find((e): e is AskEv => e.id === askId && e.kind === 'ask');
  const s = ev?.signIn;
  if (!ev || !s || ev.answered || ev.closed) return;
  const parts = [s.claude, s.github].filter(Boolean) as { state: string }[];
  if (parts.some((p) => p.state === 'open')) return;
  const failed = [s.claude?.state === 'failed' ? 'Claude' : null, s.github?.state === 'failed' ? 'GitHub' : null].filter(Boolean);
  patchEvent(taskId, askId, failed.length ? { closed: `${failed.join(' and ')} did not connect: the setup session offers it again` } : { answered: true });
}

function mark(taskId: string, askId: string, which: 'claude' | 'github', state: 'done' | 'failed') {
  const ev = getEvents(taskId).find((e): e is AskEv => e.id === askId && e.kind === 'ask');
  if (!ev?.signIn?.[which]) return;
  patchEvent(taskId, askId, { signIn: { ...ev.signIn, [which]: { ...ev.signIn[which]!, state } } as MovedSignIn });
  settle(taskId, askId);
}

/** Watches Claude's flow until it ends; an account that came in lets every task that waits for one go on. */
function watchClaude(taskId: string, askId: string, flow: string) {
  const tick = async () => {
    const f = getSetupFlow(flow);
    if (f && (f.state === 'starting' || f.state === 'url' || f.state === 'code-sent')) return void setTimeout(tick, 2000).unref?.();
    if (f?.state === 'done') {
      mark(taskId, askId, 'claude', 'done');
      activity(taskId, 'account', 'Claude connected on this server');
      const { resumeOnServerAccount } = await import('./runner.ts');
      resumeOnServerAccount();
    } else {
      mark(taskId, askId, 'claude', 'failed');
      if (f?.message) activity(taskId, 'account', `Claude sign-in: ${f.message.slice(0, 200)}`);
    }
  };
  setTimeout(tick, 2000).unref?.();
}

/**
 * Starts the sign-ins the server still needs after the move and puts their one card into the moved setup session.
 * `claudeEmail`: the account the computer was signed in with (null: Claude is ready here, or no email known).
 * `github`: GitHub is not signed in here yet. Returns what the card offers (for the note); never throws.
 */
export async function startMovedSignIns(ctx: Ctx, o: { taskId: string; from: string; claudeEmail: string | null; github: boolean }): Promise<{ claude: boolean; github: boolean }> {
  const person = ctx.person ? getPerson(ctx.person) : undefined;
  let claude: { url: string; email: string; flow: string } | null = null;
  if (o.claudeEmail && person) {
    try {
      const v = await deps.claude(ctx, o.claudeEmail);
      const until = Date.now() + waitMs();
      let f = getSetupFlow(v.id);
      while (f && f.state === 'starting' && Date.now() < until) {
        await sleep(250);
        f = getSetupFlow(v.id);
      }
      if (f?.state === 'url' && f.url) claude = { url: f.url, email: o.claudeEmail, flow: v.id };
    } catch (e) {
      activity(o.taskId, 'account', `Claude sign-in did not start: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  let github: { code: string } | null = null;
  let askId = '';
  let ghExit: number | null = null;
  if (o.github && person) {
    try {
      forgetGithubLogin(person);
      const gh = deps.github({
        cwd: personHome(person),
        taskId: o.taskId,
        onExit: (code) => {
          forgetGithubLogin(person);
          broadcast({ type: 'setup-items', person: person.id });
          ghExit = code;
          if (askId) {
            mark(o.taskId, askId, 'github', code === 0 ? 'done' : 'failed');
            activity(o.taskId, 'account', code === 0 ? 'GitHub connected on this server' : 'GitHub sign-in ended without a login');
          }
        },
      });
      const until = Date.now() + waitMs();
      while (Date.now() < until) {
        const code = githubCodeOf(gh.output());
        if (code) {
          github = { code };
          break;
        }
        if (ghExit !== null) break;
        await sleep(250);
      }
    } catch (e) {
      activity(o.taskId, 'account', `GitHub sign-in did not start: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  if (!claude && !github) return { claude: false, github: false };
  if (!getTask(o.taskId)) return { claude: false, github: false };
  const card = signInCard({ from: o.from, claude, github });
  if (card.signIn?.claude && claude) card.signIn.claude.flow = claude.flow;
  const ev = addEvent(o.taskId, card as never);
  askId = ev.id;
  if (claude) watchClaude(o.taskId, askId, claude.flow);
  if (github && ghExit !== null) mark(o.taskId, askId, 'github', ghExit === 0 ? 'done' : 'failed');
  return { claude: !!claude, github: !!github };
}

/**
 * A message to the moved session while its sign-in card waits for Claude's code (routes/tasks.ts reply): the code goes
 * to the flow, not to an agent (it is a credential). Returns null when the text is not for the card.
 */
export function claudeCodeReply(ctx: Ctx, taskId: string, askId: string | undefined, text: string): { status: number; body: unknown } | null {
  if (byAgent(ctx)) return null;
  const evs = getEvents(taskId);
  const byId = askId ? evs.find((e): e is AskEv => e.id === askId && e.kind === 'ask') : undefined;
  const card = byId ?? [...evs].reverse().find((e): e is AskEv => e.kind === 'ask' && !!e.signIn?.claude && !e.answered && !e.closed);
  const c = card?.signIn?.claude;
  if (!card || !c || c.state !== 'open' || card.answered || card.closed) return null;
  const code = text.trim();
  // Typed into the card's own field, or (a message without the card's id) only something that looks like the code:
  // long and without spaces, so a short "ok, done" still reaches the agent.
  if (!CODE.test(code) || (!byId && code.length < 30)) return null;
  try {
    const v = addAccountCode(ctx, c.flow, code);
    return { status: 200, body: { ok: true, signIn: v.state, message: v.message } };
  } catch (e) {
    return { status: 400, body: { error: (e as Error).message } };
  }
}
