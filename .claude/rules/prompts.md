---
paths:
  - "server/prompts.ts"
---

`server/prompts.ts`: all text the agents and the orchestrator read. Change it with care: every session reads it. Chat text is only for the person: `agentAppend` (and `setupAgentPrompt` in `server/setupPrompt.ts`) tells agents never to write internal notes, self-instructions, or tool-call narration (such as Monitor) into chat text (#1334).

Engine words: `agentAppend(n, devices, words)` names the engine and its own tools (step list, long commands, questions, recurring work) from an `EngineWords`: `CLAUDE_WORDS` (the default, Claude Code's TaskCreate/ToolSearch/run_in_background) or `engineWords(engine, planTool)` for Codex (`update_plan`), Antigravity (`update_steps`), ACP agents and the loop (`TodoWrite`). No engine's prompt names another engine's tools; `otherEngineNote` only says how to reach the MCP tools. Test: `steplist.test.ts`.

Pages the agents run: `pagesByUrl` and `serverPagesNote` branch on the server's network (`meshNet`: `TASKDESK_MESH_CONTROL` set): on the Dreamshift network share links (`share_port`, the dev server start call, `taskdesk://netshare/<id>`), never a localhost address or a host name of the server; else pages on the person's computer (`http://localhost:<port>`). `server/tools.ts` uses the same for `PREVIEW_LINKS` and the `ui` text. Test: `devservers.test.ts`.

One rule, one place: a rule the system prompt states (e.g. "To-do or reminder" in `agentAppend`) is not repeated in tool descriptions; a description says only what its field does and points to the rule by name. Every turn pays for each copy.
