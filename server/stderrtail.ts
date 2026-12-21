/**
 * The last part of a Claude Code process's stderr, for sessions Dreamshift starts with its own spawner (run as the owner
 * on a shared server, over SSH on another place, on the person's computer). The Agent SDK keeps such a tail and puts
 * it into its exit error (". stderr: …") only for a process it spawned itself; with spawnClaudeCodeProcess its error
 * stays a bare "Claude Code process exited with code 1" and the reason was only in the service log. `withStderrTail`
 * adds it in the SDK's own format, so the person sees why and crashRetryDelay treats it like the SDK's errors.
 */

/** At most this many characters of stderr go into the error (the SDK keeps 2048; an error card needs less). */
export const STDERR_TAIL_CHARS = 1000;

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g;
/** Keys and tokens a stderr line might echo: never into a task event. */
const SECRETS = /\b(sk-ant-[\w-]+|sk-or-[\w-]+|sk-[\w-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[\w]{20,})|(\bBearer\s+)[\w.~+/=-]{8,}/g;

export type StderrTail = { add: (chunk: string) => void; text: () => string };

/** Collects a process's stderr, keeping only the last `max` characters, without color codes and keys. */
export function stderrTail(max = STDERR_TAIL_CHARS): StderrTail {
  let tail = '';
  return {
    add(chunk) {
      tail = (tail + chunk).slice(-4 * max).replace(/^[\uDC00-\uDFFF]/, '');
    },
    text() {
      const clean = tail.replace(ANSI, '').replace(SECRETS, (_m, _key, bearer) => (bearer ? `${bearer}[hidden]` : '[hidden]')).trim();
      return clean.length > max ? `…${clean.slice(-max).replace(/^[\uDC00-\uDFFF]/, '').replace(/^\S*\s/, '')}` : clean;
    },
  };
}

/** A bare exit of the Claude Code process, as the SDK words it when it has no stderr. */
export const BARE_EXIT = /^Claude Code process (exited with code \d+|terminated by signal \w+)\.?$/;

/** The turn's error with the stderr tail added, like the SDK does; other errors and an empty tail stay as they are. */
export function withStderrTail(error: string, tail: string | null | undefined): string {
  const t = tail?.trim();
  if (!t || !BARE_EXIT.test(error.trim())) return error;
  return `${error.trim().replace(/\.$/, '')}. stderr: ${t}`;
}
