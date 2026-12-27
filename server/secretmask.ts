// Masks keys and tokens in a text before it is stored or shown: tool call arguments (toolcalls.ts), handover
// transcripts and read_history (sessionhandover.ts) and a process's stderr tail (stderrtail.ts). One list, so a key
// format added here is hidden everywhere. Tested in secretmask.test.ts.

/** Keys and tokens by their known prefix, and the value after "Bearer ". */
const SECRET_PATTERNS = /\b(sk-ant-[\w-]+|sk-or-[\w-]+|sk-[\w-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[\w]{20,}|xox[baprs]-[\w-]+|AIza[0-9A-Za-z_-]{30,})|(\bBearer\s+)[\w.~+/=-]{8,}/g;

/** The text with every key replaced by `[hidden]`; "Bearer " stays, so the reader still sees what it was. */
export function scrubSecrets(text: string): string {
  return text.replace(SECRET_PATTERNS, (_m, _key, bearer) => (bearer ? `${bearer}[hidden]` : '[hidden]'));
}
