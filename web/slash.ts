// Slash commands in the reply box, like Claude Code's: "/" opens a list of commands. Claude Code's own commands that
// have a Dreamshift button run that (the model picker for /model, Rewind for /rewind, …); every other command, the
// project's and the person's own commands and skills included, goes to the agent as the message, where Claude Code
// runs it. The list comes from the task's session (`Task.commands`, Claude Code's supportedCommands, kept by
// server/runner.ts); before a session has one, the built-in list below. Pure, tested in slash.test.ts; shared with
// the server (`shownCommands`).
import { plainInput, slashDraft } from "./textin.ts";
import { clip } from "./imagerefs.ts";

/** One command as Claude Code describes it (the SDK's SlashCommand). */
export type SessionCommand = { name: string; description: string; argumentHint?: string; aliases?: string[]; builtin?: boolean };

/** What a command does here: a ⌘K command of the app (its id), clear the conversation, print its result into the chat
 *  (server/slashout.ts, like Claude Code prints it), or go to the agent. */
export type SlashRun = { kind: "command"; id: string } | { kind: "clear" } | { kind: "output" } | { kind: "agent" };

export type Slash = { name: string; description: string; argumentHint?: string; aliases?: string[]; run: SlashRun; own?: boolean };

/** Claude Code's commands that are a button in Dreamshift. With arguments, /compact goes to the agent (custom instructions). */
const MAPPED: Record<string, { run: SlashRun; description: string; aliases?: string[] }> = {
  compact: { run: { kind: "command", id: "compact" }, description: "Compact the conversation; add instructions to say what to keep" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  model: { run: { kind: "command", id: "model" }, description: "Pick the model of this chat" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  clear: { run: { kind: "clear" }, description: "Start a new conversation in this chat (its messages stay)", aliases: ["reset", "new"] }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  context: { run: { kind: "output" }, description: "How much of the context window this chat uses" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  status: { run: { kind: "output" }, description: "Model, account, folder, branch, session and context of this chat" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  todos: { run: { kind: "output" }, description: "The agent's step list" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  agents: { run: { kind: "output" }, description: "Subagents of this chat" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  usage: { run: { kind: "output" }, description: "The provider's limits and what this chat used", aliases: ["cost", "stats"] }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  rewind: { run: { kind: "command", id: "rewind" }, description: "Go back to an earlier message (code and/or conversation)", aliases: ["checkpoint", "undo"] }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  resume: { run: { kind: "command", id: "search" }, description: "Find another chat", aliases: ["continue"] }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  mcp: { run: { kind: "command", id: "connectors" }, description: "Connectors (MCP servers)" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  login: { run: { kind: "command", id: "account" }, description: "AI accounts and providers" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  logout: { run: { kind: "command", id: "account" }, description: "AI accounts and providers" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  config: { run: { kind: "command", id: "settings" }, description: "Settings", aliases: ["settings"] }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  permissions: { run: { kind: "command", id: "settings" }, description: "Settings", aliases: ["allowed-tools"] }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  hooks: { run: { kind: "command", id: "settings" }, description: "Settings" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  help: { run: { kind: "command", id: "help" }, description: "Keyboard shortcuts and help" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  bug: { run: { kind: "command", id: "report-bug" }, description: "Report a bug", aliases: ["feedback"] }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  doctor: { run: { kind: "command", id: "setup" }, description: "Check the setup" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  terminal: { run: { kind: "command", id: "terminal" }, description: "A terminal in the chat's folder" }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
};

/** Before a session lists its commands (a new task, another engine): Claude Code's commands that run in the agent. */
const AGENT_DEFAULTS: SessionCommand[] = [
  { name: "init", description: "Write the agent's instructions file for this codebase", builtin: true }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  { name: "review", description: "Review a pull request", argumentHint: "[PR number]", builtin: true }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  { name: "security-review", description: "Security review of the pending changes on this branch", builtin: true }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
  { name: "pr-comments", description: "Get the comments of a GitHub pull request", builtin: true }, // i18n-ignore: English kept (search, server); SlashMenu shows it translated
];

/** The commands a session reports, without the ones bound to a terminal (Claude Code says which). */
export function shownCommands(list: SessionCommand[], terminal: string[] = []): SessionCommand[] {
  const off = new Set(terminal);
  const seen = new Set<string>();
  const out: SessionCommand[] = [];
  for (const c of list) {
    const name = String(c.name ?? "").trim();
    // A display name with a space cannot be typed as /name (the SDK's note), except a trailing " (MCP)".
    if (!name || off.has(name) || seen.has(name) || (/\s/.test(name) && !/ \(MCP\)$/.test(name))) continue;
    seen.add(name);
    out.push({
      name,
      description: clip(String(c.description ?? ""), 200),
      ...(c.argumentHint ? { argumentHint: clip(String(c.argumentHint), 80) } : {}),
      ...(c.aliases?.length ? { aliases: c.aliases.map(String) } : {}),
      ...(c.builtin ? { builtin: true } : {}),
    });
  }
  return out;
}

/** Every command for the menu: Dreamshift's buttons first, then the session's (or the defaults), A–Z within each. */
export function slashList(session: SessionCommand[] | null | undefined): Slash[] {
  const out: Slash[] = [];
  const names = new Set<string>();
  for (const [name, m] of Object.entries(MAPPED)) {
    const s = session?.find((c) => c.name === name);
    out.push({ name, description: m.description, ...(s?.argumentHint || name === "compact" ? { argumentHint: s?.argumentHint || "[instructions]" } : {}), aliases: m.aliases, run: m.run, own: true });
    names.add(name);
    for (const a of m.aliases ?? []) names.add(a);
  }
  const rest = (session?.length ? session : AGENT_DEFAULTS).filter((c) => !names.has(c.name));
  rest.sort((a, b) => a.name.localeCompare(b.name));
  for (const c of rest) out.push({ name: c.name, description: c.description, argumentHint: c.argumentHint, aliases: c.aliases, run: { kind: "agent" } });
  return out;
}

/** The command name being typed: the reply box holds only "/" and a name so far (no space yet), else null. The slash
 *  and name as a Chinese or Japanese keyboard types them count too ("／ｍｏ", "・mo": textin.ts slashDraft). */
export function slashQuery(draft: string): string | null {
  const m = /^\/([\p{L}\p{M}\p{N}_:.-]*)$/u.exec(slashDraft(draft) ?? "");
  return m ? m[1] : null;
}

/** Commands for what was typed: name starts first, then an alias that starts so, then the name or description contains it. */
export function matchSlash(query: string, list: Slash[]): Slash[] {
  const q = query.toLowerCase();
  if (!q) return list;
  const rank = (s: Slash) => {
    const n = s.name.toLowerCase();
    if (n.startsWith(q)) return 0;
    if (s.aliases?.some((a) => a.toLowerCase().startsWith(q))) return 1;
    if (n.includes(q)) return 2;
    // The text only from three letters on: "/re" should not list every command with "re" somewhere in its text.
    if (q.length >= 3 && s.description.toLowerCase().includes(q)) return 3;
    return 9;
  };
  return list
    .map((s, i) => ({ s, r: rank(s), i }))
    .filter((x) => x.r < 9)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.s);
}

/** A message that is a command: "/name args". */
export function parseSlash(text: string): { name: string; args: string } | null {
  // A trailing " (MCP)" is part of an MCP prompt's command name (the SDK's note).
  // The name as a Chinese or Japanese keyboard types it ("／ｃｏｍｐａｃｔ") is the same command (textin.ts); the
  // arguments stay as typed.
  const m = /^\/([\p{L}\p{M}\p{N}_:.-]+(?: \(MCP\))?)(?:[ \t]+([\s\S]*))?$/u.exec(plainHead(text.trim()));
  return m ? { name: m[1], args: (m[2] ?? "").trim() } : null;
}

const plainHead = (t: string) => {
  const head = /^\S+/.exec(t)?.[0] ?? "";
  return plainInput(head) + t.slice(head.length);
};

/** A command as Claude Code reads it: its name in ASCII ("／ｃｏｍｐａｃｔ 要点" → "/compact 要点"), the rest as typed. Any
 *  other text as it is. For the copy the agent gets; the chat shows what was typed. */
export function commandText(text: string): string {
  return parseSlash(text) ? plainHead(text.trim()) : text;
}

/** What sending `text` does: a Dreamshift action (with its command), or null (it goes to the agent as typed). */
export function slashAction(text: string, list: Slash[]): { slash: Slash; args: string } | null {
  const p = parseSlash(text);
  if (!p) return null;
  const name = p.name.toLowerCase();
  const slash = list.find((s) => s.name.toLowerCase() === name || s.aliases?.some((a) => a.toLowerCase() === name));
  if (!slash || slash.run.kind === "agent") return null;
  // /compact with instructions: Claude Code compacts with them (the message goes to the agent).
  if (slash.name === "compact" && p.args) return null;
  return { slash, args: p.args };
}

/** Is this message a command of the session's Claude Code (so Dreamshift adds nothing in front of it or after it)?
 *  Only a name the session knows: "/tmp is full" stays a message. */
export function isAgentCommand(text: string, session: SessionCommand[] | null | undefined): boolean {
  const p = parseSlash(text);
  if (!p) return false;
  const name = p.name.toLowerCase();
  return (session?.length ? session : AGENT_DEFAULTS).some((c) => c.name.toLowerCase() === name || c.aliases?.some((a) => a.toLowerCase() === name)) || name === "compact";
}
