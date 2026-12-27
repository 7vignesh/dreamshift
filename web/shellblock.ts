/** Shell command blocks in chat messages (like Claude's): a ```bash (sh, shell, zsh, console) block gets a Run button
 *  next to Copy that runs it in the app's terminal, and light colors (the program, flags, strings, comments). Pure;
 *  tested in shellblock.test.ts. */

export const SHELL_LANGS = new Set(["bash", "sh", "shell", "zsh", "console", "terminal"]);

/** The language of a `<code>` element's class ("language-bash" → "bash"). */
export const langOf = (cls: string | null | undefined) => /(?:^|\s)language-([\w-]+)/.exec(cls ?? "")?.[1]?.toLowerCase() ?? "";

/** A command line without its comment: a `#` that starts a word, outside quotes (`echo '#1' # note` keeps `'#1'`; a
 *  `#` inside a word, as in a link's `/#top` or `${#list[@]}`, starts none). */
const code = (line: string) =>
  shellTokens(line)
    .filter((x) => x.k !== "com")
    .map((x) => x.t)
    .join("");
/** Whether a command line goes on in the next one: it ends in an unescaped `\` (one in a comment ends nothing). */
const continues = (line: string) => (/\\+$/.exec(code(line))?.[0].length ?? 0) % 2 === 1;
/** Whether a command line ends in `&&`, `||` or `|`, so the shell reads its next command from the line after it. */
const joins = (line: string) => /^(?:&&|\|\|?)$/.test(shellTokens(code(line).trimEnd()).at(-1)?.t ?? "");
const PROMPT = /^\s*\$ /;
/** The prompt a shell shows, if any, on the line after `&&`, `||` or `|`: its own again or `> `. */
const JOINED_PROMPT = /^\s*[$>] /;
/** The shell's `> ` prompt on a line that goes on the command above (an empty line may have lost its space). Only at
 *  the line's start: an indented `> file` is a redirect. */
const MORE_PROMPT = /^>(?: |$)/;
/** The lines without the shell's `> ` prompt when each one has it; else as they are (a `> ` is then their own text). */
const unprompted = (lines: string[]) => (lines.every((l) => MORE_PROMPT.test(l)) ? lines.map((l) => l.replace(MORE_PROMPT, "")) : lines);
/** The quote a command leaves open at its end (`"`, `'` or `$'`), or "": its last token is a string without its end. */
function openQuote(cmd: string): string {
  const toks = shellTokens(cmd);
  const last = toks.at(-1);
  if (last?.k !== "str") return "";
  const q = last.t[0] === "'" && toks.at(-2)?.t.endsWith("$") ? "$'" : last.t[0];
  const closed = q === '"' ? /^"(?:[^"\\]|\\[\s\S])*"$/ : q === "'" ? /^'[^']*'$/ : /^'(?:[^'\\]|\\[\s\S])*'$/;
  return closed.test(last.t) ? "" : q;
}
const HEREDOC_WORD = /^\\?([A-Za-z_][\w.-]*)$/;
const HEREDOC_QUOTED = /^(?:'([A-Za-z_][\w.-]*)'|"([A-Za-z_][\w.-]*)")$/;

/** The end word of a heredoc a command line starts (`cat <<'EOF'`, `<<-END`, `<<\EOF`), if any; ignores `<<` inside
 *  quotes or comments, `<<<` here-strings, and arithmetic shifts like `$((1<<2))` or `$(( a << b ))`. */
function heredocEnd(line: string): string | undefined {
  const toks = shellTokens(line);
  let arith = 0; // open `((`: a `<<` inside `$(( a << b ))` or `(( a << b ))` is a shift
  for (let i = 0; i + 1 < toks.length; i++) {
    if (toks[i].k !== "str" && toks[i].k !== "com") arith += (toks[i].t.match(/\(\(/g)?.length ?? 0) - (toks[i].t.match(/\)\)/g)?.length ?? 0);
    if (arith > 0 || toks[i].k !== "op" || toks[i].t !== "<" || toks[i + 1].k !== "op" || toks[i + 1].t !== "<") continue;
    if (i > 0 && toks[i - 1].k === "op" && toks[i - 1].t === "<") continue;
    let j = i + 2;
    if (toks[j]?.k === "op" && toks[j].t === "<") continue;
    if (toks[j] && toks[j].k !== "str" && toks[j].k !== "com" && toks[j].t.startsWith("-")) {
      if (toks[j].t === "-") j++;
      else {
        const m = HEREDOC_WORD.exec(toks[j].t.slice(1));
        if (m) return m[1];
        continue;
      }
    }
    while (j < toks.length && /^\s+$/.test(toks[j].t)) j++;
    const tok = toks[j];
    if (!tok || tok.k === "com" || tok.k === "op" || tok.k === "var") continue;
    const m = tok.k === "str" ? HEREDOC_QUOTED.exec(tok.t) : HEREDOC_WORD.exec(tok.t);
    if (m) return m[1] ?? m[2];
  }
  return undefined;
}

/** The command to run from a block's text: `$ ` prompts dropped; when some lines have a prompt, only those count (the
 *  rest is output), together with the lines that belong to a prompted command: those after a line ending in `\`, `&&`,
 *  `||` or `|`, those up to the end of a quoted string (when it ends before the next prompt) and a heredoc's body up to
 *  its end word. The shell's `> ` prompt on those lines goes too. Empty when nothing is left. */
export function commandOf(text: string, lang: string): string {
  const lines = text.replace(/\n$/, "").split("\n");
  void lang;
  if (!lines.some((l) => PROMPT.test(l))) return lines.join("\n").trim();
  const kept: string[] = [];
  let more = false;
  let joined = false;
  let until: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (until !== undefined) {
      kept.push(l);
      if (l.trim() === until) until = undefined;
      continue;
    }
    if (more || joined || PROMPT.test(l)) {
      let line = more ? l.replace(MORE_PROMPT, "") : l.replace(joined ? JOINED_PROMPT : PROMPT, "");
      let quote = openQuote(line);
      let end = i;
      while (quote && end + 1 < lines.length && !PROMPT.test(lines[end + 1])) quote = openQuote(`${quote}\n${lines[++end]}`);
      if (!quote && end > i) {
        line = [line, ...unprompted(lines.slice(i + 1, end + 1))].join("\n");
        i = end;
      }
      kept.push(line);
      more = continues(line);
      joined = joins(line);
      until = heredocEnd(line);
      if (until === undefined) continue;
      const last = lines.findIndex((x, at) => at > i && x.replace(MORE_PROMPT, "").trim() === until);
      if (last > 0) lines.splice(i + 1, last - i, ...unprompted(lines.slice(i + 1, last + 1)));
    }
  }
  return kept.join("\n").trim();
}

export type ShellTok = { t: string; k?: "cmd" | "sudo" | "flag" | "str" | "var" | "com" | "op" };

/** Splits one line into colored parts: the first word of each command (after sudo/env), flags, quoted strings,
 *  $VARS, comments and the operators | && ; >. */
export function shellTokens(line: string): ShellTok[] {
  const out: ShellTok[] = [];
  // A `#` starts a comment only at the start of a word (line start, after whitespace or an operator), not after a
  // variable (`$DIR#frag`) or a closing quote (`"a"#b`), where the shell keeps it as part of the word.
  // Single quotes take everything up to the next quote as it is, a backslash too (`tr '\' '/'`); only `$'…'` and double
  // quotes have escapes. Outside quotes a backslash keeps the next character in the word (`it\'s` opens no string).
  const re = /(\s+)|((?<![^\s|;&<>])#.*$)|((?<=\$)'(?:[^'\\]|\\[\s\S]?)*'?|'[^']*'?|"(?:[^"\\]|\\[\s\S]?)*"?)|(\|\||&&|[|;&]|>>?|<)|(\$\{?\w+\}?)|((?:[^\s|;&<>'"\\]|\\.?)+)/g;
  let start = true;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    const [s, ws, com, str, op, v, word] = m;
    if (ws) out.push({ t: s });
    else if (com) out.push({ t: s, k: "com" });
    else if (str) (out.push({ t: s, k: "str" }), (start = false));
    else if (op) (out.push({ t: s, k: "op" }), (start = true));
    else if (v) (out.push({ t: s, k: "var" }), (start = false));
    else if (word) {
      if (start && /^(sudo|env|time|exec|nohup)$/.test(word)) out.push({ t: s, k: "sudo" });
      else if (start && /^\w+=/.test(word)) out.push({ t: s, k: "var" });
      else if (start) (out.push({ t: s, k: "cmd" }), (start = false));
      else out.push({ t: s, k: /^--?[\w-]/.test(word) ? "flag" : undefined });
    }
  }
  return out;
}
