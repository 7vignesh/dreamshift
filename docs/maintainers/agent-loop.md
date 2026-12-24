# Dreamshift's own agent loop (engine `loop`)

OpenRouter, local models (Ollama, LM Studio) and custom endpoints ran only on Claude Code (`ANTHROPIC_BASE_URL` +
`apiKeyHelper`). A fresh install without Claude Code could not use them, and the welcome tour asked to install Claude
Code first. The `loop` engine runs them without Claude Code: a small coding agent inside the Dreamshift service.

## When it runs

`engineOf(p)` in `server/providers.ts` (`ownLoop`):

- Only provider kinds in `LOOP_KINDS`: `openrouter`, `ollama`, `lmstudio`, `anthropic` (custom endpoint).
- Never on a shared server (multiplayer): the loop's tools would run as the service user (see "Not yet").
- A custom endpoint (`OPT_IN_LOOP`) only with its own setting `loop: true`: it may speak only Anthropic's Messages
  API, where `/v1/chat/completions` is a 404. Not by the env, not because Claude Code is missing.
- `TASKDESK_OWN_LOOP=1`: on for the others; `TASKDESK_OWN_LOOP=0`: off for them.
- Else the provider's own setting `loop: true` (`POST /api/providers/<id>` `{loop: true}`), and always when Claude Code
  is not installed (`claudeCodeInstalled`: `TASKDESK_CLAUDE`, the usual folders, the PATH).
- The choice is made with the service's machine in mind (Claude Code installed here or not). A task on another place
  (SSH, the person's computer) whose provider is on the loop is refused there (`elsewhere` cap); with Claude Code only
  on that place, set `TASKDESK_OWN_LOOP=0` or install Claude Code here.

Nothing changes for an install that has Claude Code and does not turn it on. `/api/providers` reports `engine: 'loop'`
and its caps, so the UI hides what the engine cannot do.

## Caps (`server/engines.ts`)

| cap | loop | why |
| --- | --- | --- |
| rewind | yes | conversation only (no file checkpoints): the next turn starts a new session with a handover of the chat before that message |
| forkSession | yes | the fork copies the session file, cut before the chosen message (`forkAt` in `runner.ts`); when nothing before that message is in the session file, the fork starts a new session, which hears the conversation so far (runTurn) |
| compact | yes | `/compact` and ⇧C summarize the session |
| liveMessages | no | messages that come while it works start the next turn |
| incognito | no | |
| elsewhere | no | runs in the service's process, only on this computer or server |
| sharedServer | no | tools run as the service user |
| contextSize | yes | `reportedContext` from the API's usage |

## The turn (`server/agentloop.ts`, glue in `runLoopTurn` in `server/runner.ts`, provider parts in `server/loopturn.ts`)

- One OpenAI-compatible `POST …/v1/chat/completions` per step, `stream: true` with `stream_options.include_usage`,
  `tools` as functions. OpenRouter, Ollama, LM Studio and most gateways speak it (the Anthropic API too, through its
  OpenAI-compatible endpoint). Key as `Authorization: Bearer`; custom endpoints also get `x-api-key`. Only OpenRouter
  gets `usage: {include: true}` (`extraBody`; other servers may refuse a field they do not know). Network errors (also a
  connection that drops while the answer streams) and 5xx are tried 3 times; an error the API sends inside the stream is
  not. An SSE stream that ends without a `finish_reason` or `[DONE]` is also retried as an interrupted response.
  Its partial text, usage and tool calls never reach the turn or the saved session.
- Ollama is the exception (#5783): its OpenAI and Anthropic endpoints ignore `num_ctx`, so a model there runs with the
  server's default (4096 in many installs) and Ollama cuts Dreamshift's prompt (about 25k tokens) without a word. The loop
  calls Ollama's native `POST /api/chat` instead (`ollamaContext`: `options.num_ctx` = the window below, `num_predict` =
  the output limit; `ollamaMessages` turns tool call arguments into objects and names a tool result's call; the NDJSON
  answer with `thinking`, `tool_calls`, `done_reason`, `prompt_eval_count` and `prompt_eval_cached_count` becomes the
  same answer). One-shot questions use the same num_ctx, so Ollama never loads the model again for them. Calls to Ollama
  go through `patientFetch` (node:http, no 5-minute header and body timeouts of Node's fetch: Ollama sends its headers
  only with the first token, after the load and the whole prompt, which takes longer on a slow computer), and an Ollama
  5xx is not asked again (#5784): the turn ends at once with an error row in Ollama's words, "Ollama answered 500: …",
  plus what to do (`loopHttpText`, failure kind `request`: no retries, no move, no bug report offer). A bare JSON error
  line in an SSE stream (Ollama's OpenAI endpoint after the stream began) is that call's error.
- An answer without text and tool calls is not saved (APIs refuse an assistant message without content; `repair`
  drops such messages from older sessions). An answer cut at the output limit (`finish_reason: length`) says so in the
  chat. OpenRouter's `reasoning_details` (thought signatures; streamed pieces merged, `mergeDetail`) go back with the
  assistant message. A streamed tool-call piece without an `index` starts a new call when it brings a new id, else
  continues the last one.
- Step: model call → its text becomes a chat message → each tool call runs → results go back → next call, until an
  answer without tool calls (or 150 steps).
- Built-in tools, with Claude Code's names and argument names so the chat shows them as usual: `Bash` (bash -c in the
  task folder, timeout default 2 min, at most 10; done when its own process exits plus a 200 ms drain of the pipes, so
  a child started in the background (`server &`) keeps running and does not hold the call; the process group is
  killed only on timeout or Stop), `Read` (a binary file, one with a NUL byte in its first 8000 bytes as git tests it,
  is an error that names its size and kind instead of mojibake; a long file stops at the last whole line that fits and
  names the offset to read on from), `Write`, `Edit`
  (exact replacement, unique unless `replace_all`; all three refuse a pipe, socket or device), `Glob`
  (`fs.globSync`), `Grep` (ripgrep, else grep -rnE; both search hidden files, not `.git` or `node_modules`). Other output
  is cut in the middle at 30k characters. Commands get the service's env without provider keys, plus `TASKDESK_TASK`.
- Dreamshift tools and the task's connectors: the same set as Codex and Antigravity (`engineServers`), called in process
  (`handleMcp`, `handleEngineMcp`), no HTTP. Function names `mcp__<server>__<tool>` (made valid and at most 64
  characters, `loopFunctionName`; two that come out the same get `_2`, `_3`). All connector tools while the total stays under 80, else only `connectors.call_tool`
  (lists and calls every tool). Dreamshift tool calls get no chat row (like Codex).
- A failed tool (an error, invalid JSON arguments, an unknown tool) goes back to the model as `Error: …`; the turn goes
  on. Invalid JSON arguments stay in the session as `{}`: strict servers (vLLM, llama.cpp) parse them again with every
  later request. Stop ends a connector or Dreamshift tool call that hangs (the call races the abort).

## Hooks and Bot levels (`server/loophooks.ts`)

Claude Code runs the PreToolUse hooks of the settings before each tool call; the team profile's kit hooks enforce Bot
levels (merge-needs-green), no AI attribution, pinned installs and the private-data scan there. A Bot's level also holds
in a Claude Code session without the team profile: its own SDK PreToolUse hook (`levelHooks` in `server/loophooks.ts`,
set by `sessionHooks` in `runner.ts`) runs `levelBlock`, also on the target of `connectors.call_tool`. The loop does the same
before each of its tool calls (`guard` in `LoopOptions`, `loopGuard`):

- The command hooks of `~/.taskdesk/settings.json` and `~/.claude/settings.json`, then for each folder from the task
  folder up to the repository root (the first folder with `.git`; without one, up to the home folder or the filesystem
  root; the home folder is not read again) its `.taskdesk/settings.json`, `.taskdesk/settings.local.json`,
  `.claude/settings.json` and `.claude/settings.local.json`, in that order. A hook with the same matcher and command in
  two files runs once. Matched like Claude Code on the name Claude Code would see
  (`Bash`, `Edit`, `mcp__server__tool`): a matcher of only letters, digits, `_`, `-`, spaces, `,` and `|` is a name or
  a list of names (`Edit|Write`, `Edit, Write`), any other one a regular expression tested anywhere in the name
  (`^mcp__github`). Each gets the call as JSON on stdin (`tool_name`, `tool_input`, `cwd`, `session_id`,
  `hook_event_name`). Exit 2, or a JSON answer with `permissionDecision: deny` or `decision: block`, refuses the call;
  the model gets the hook's text as the tool's error. `permissionDecision: ask` or `defer` refuses it too, since nobody
  can answer during a loop turn. A JSON answer with `hookSpecificOutput.updatedInput` changes the call: the next hooks
  get the new input, the Bot level is checked on it again, and it is what runs. Other failures let it run. A hook runs up to its `timeout` (seconds; without one 600, Claude Code's default, so a test gate
  before a commit can finish); the timeout and Stop end its whole process group, children too, and a timed-out hook lets
  the call run. Stop starts no hook after it.
- A Bot's level always, also without the team profile: `levelBlock` from `kit/hooks/merge-needs-green.mjs` (below level
  2 no PR merge, below 3 no deploy or publish command).
- A connector call through `connectors.call_tool` is checked twice: as itself and as the target tool with its
  `arguments` (`unwrapCallTool` in `kit/lib/pretool.mjs`; the hook Codex runs, `kit/hooks/engine-guard.mjs`, does the
  same). `arguments` must be an object: `enginemcp.ts` refuses JSON text or a list, whose content no hook would see.
- On a Linux server the heavy-job slots wrap a heavy Bash command (`heavyInput`), as for Claude Code.

## Instructions files

The system prompt ends with the instructions Claude Code would load (`loopInstructions` in `loopturn.ts`): the
person's `~/.claude/CLAUDE.md`, then each `CLAUDE.md` and `AGENTS.md` from the repository root down to the task folder,
with `@path` imports resolved as Claude Code reads them, by the rule `taskdesk doctor` counts them with
(`importRefs` and `importTarget` in `kit/lib/claudeimports.mjs`): anywhere in the text, "See @README.md for …" too, relative to
the file, `\ ` for a space; none in a code span, a fenced code block or quotes; four hops deep; a line that is only an
import is replaced by the file, the files of the others follow the text. Capped (`INSTRUCTIONS_MAX`: 24k characters for the person's, 48k for the project's);
a cut file says so and names the file to read for the rest.
- Errors: 402, 429 and quota texts → a limit (the existing fallback to the next provider); 401/403 → "check the key";
  others → the turn's error.
- The orchestrator and small calls (`oneShot`, `askSmall`) use one plain call on the same provider (`loopOneShot`).

## Session state

- One JSON file per session: `<data>/loop/<sessionId>.json` (`{id, messages, updatedAt, counted}`, mode 600), written after every
  step (temp file + rename). The system prompt is not stored; it is built every turn (`loopIntro` + `agentAppend` +
  memory + `LOOP_NOTE`). `loopIntro` names today's date where the person is (Settings `timeZone`, else this computer's).
- `Task.sessionId` = `loop-<uuid>`, `sessionProvider` = the provider. The runner's handover rules work unchanged: a move
  to another provider, place or owner starts a new session with the conversation so far. The same provider on another
  engine (the setting changed, or Claude Code was installed) is a move too (`foreignSession` in `engines.ts`, checked
  in `runTurn`): a `loop-…` id never goes to Claude Code as `--resume`, and a Claude Code session id never to the loop;
  the new session gets the handover transcript. (The Claude Code session file stays on disk; the task points at the
  new session, since the conversation went on elsewhere.)
- Resume: the next turn loads the file. A turn a restart or Stop cut off after the model asked for tools: each tool call
  without a result gets one that says it was interrupted (`repair`), else the API refuses the conversation.

## Compaction

- The window: `TASKDESK_LOOP_CONTEXT`, else OpenRouter's model list (`context_length`), else for Ollama the `num_ctx` the
  loop asks it for (`ollamaWindow`: at least 32k, `OLLAMA_LOOP_WINDOW`, more when the Modelfile's `num_ctx` in
  `/api/show` says more, never above the trained length), else 32k for LM Studio and 128k for others. A chat's own
  smaller window (`Task.contextWindow`) wins, also as Ollama's `num_ctx`. A looked-up window is kept 12 h; a fallback after a failed lookup (no answer, an error answer) only a
  minute.
- A new turn starts from the size the API counted for the last call (`counted` in the session file) plus an estimate of
  the messages since. 4 characters a token alone is far too low for Chinese, Hindi or Urdu text and for lockfiles, and
  such a chat passed its window without a compaction. Without a count (a server that sends no usage, a fork cut before
  the last call, right after a compaction) the estimate is all there is.
- Before a step, when the last call used more than 75 % of it and the messages (the call minus the system prompt and
  the tools) are what fills it (over 20 % of the window), at most once per step and again only after the messages grew a
  tenth of the window (also after a summary that came back empty or cut at its output limit, which never
  replaces the conversation): the older part (up to the current turn's person message)
  is summarized by one call without tools and without an output limit of its own (a reasoning model's thinking would use it
  up); the session becomes the summary note + the current turn. When the current
  turn alone is the bulk, all is summarized and the agent is told to go on. A `compact` chat row with both sizes and the
  summary; a manual `/compact` is only that.

## Usage

Every call is one `observeUsage` row (model, input without cached, cached reads, output; its id the API's id plus the
session and the step, since Ollama repeats ids) with the provider kind, so
OpenRouter counts as paid per use. OpenRouter's own cost (`usage.include`) also adds to `Task.costUsd`.

## Not yet

- Shared servers: tools would need to run as the task's owner (the run-as wrapper has no plain shell mode for this; a
  `bash` mode plus file tools through it is the next step). Until then `ownLoop` is off in multiplayer.
- Live messages during a turn, code rewind (file checkpoints), images in tool results (they become `[image]`), web search,
  subagents, skills, a step list (TaskCreate).
- Hooks: only PreToolUse command hooks (no PostToolUse, UserPromptSubmit, SessionStart, prompt hooks).
- A turn does not survive a restart of the service in the middle: the next turn resumes the saved session.
- No UI switch yet: the setting is the API (`loop` on the provider) or `TASKDESK_OWN_LOOP`.
