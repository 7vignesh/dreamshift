---
paths:
  - server/env.ts
  - server/telemetry.test.ts
  - kit/test/telemetry.test.mjs
  - kit/connectors/*.json
  - server/training.test.ts
  - server/usagelog.ts
  - web/ProviderWizard.tsx
  - server/acpagents.ts
  - deploy/acp-agents.json
---

# Telemetry is off by default

Everything Dreamshift installs, bundles or starts runs with the tool's telemetry, error reporting and feedback off. Checked against each tool's own documentation (2026-12-26).

- **Environment of every session, terminal and command** (`cleanEnv`, `TELEMETRY_OFF` in `server/env.ts`): `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DO_NOT_TRACK`, `CUA_DRIVER_RS_TELEMETRY_ENABLED=0`. A parent shell's value never wins; a caller's `extra` does. Claude Code's umbrella switch also stops its auto-update and feature-flag fetching (Remote Control is then unavailable); Dreamshift does not use either. The run-as wrapper, the Mac and other places forward every `CLAUDE_CODE_*` variable, so the switch reaches a session run as another user too.
- **Codex** (`CODEX_TELEMETRY_OFF`, `codexTelemetryArgs` in `server/env.ts`): `analytics.enabled=false`, `feedback.enabled=false`, `otel.metrics_exporter="none"` in the config of every turn and on every app-server command line (Codex config reference).
- **Connectors of the kit**: `kit/connectors/*.json` are all audited in `kit/test/telemetry.test.mjs` (flags or env where the tool has a switch, a note where it has no telemetry, vendor-run ones are not ours). A new setup fails that test until it is audited. Connectors from a registry start with the environment above, so they get `DO_NOT_TRACK=1`.
- **ACP agents** (`AGENTS` in `server/acpagents.ts`): each agent's telemetry and training switches are in its fixed `env` (the run-as wrapper's mode sets the same, the sign-in terminal and other machines get it too), its `args`/`login`, or a root-owned settings file the installer writes from the pin's `settings` (Gemini CLI's `system-defaults.json`, Kiro's `default-settings.json` via `KIRO_DEFAULT_SETTINGS`; left out where the server's pinned install is not, `pinnedFileEnv`; every deploy runs the installer again for each installed agent, a no-op unless its pin or settings changed, so agents installed before get the files). `ACP` in `server/telemetry.test.ts` audits every agent with its documentation link: a new agent fails until it is read; an agent without a switch Dreamshift can set says why (`none`: Cursor, Devin, Pi). Checked 2026-12-27.
- **What the person sees**: the add-provider wizard's sign-in step shows one short line of what Dreamshift turns off (`KIND_TURNED_OFF` for Claude Code and Codex, `AGENT_TURNED_OFF` for each ACP agent with a switch; the catalog's `turnedOff`) on the web, the iPhone and Android, never the raw command with its env. `server/telemetry.test.ts` wants a line for every audited agent with a switch and none for `none` agents.
- **Spawn sites** are scanned by `server/telemetry.test.ts` (Codex app-server, CUA driver).
- **Training on a person's data** is an account setting at the AI provider; Dreamshift cannot switch it with an env variable or a flag. `KIND_TRAINING` in `server/providers.ts` holds a note and the provider's own page for Claude, Codex (ChatGPT), Antigravity and OpenRouter, `AGENT_TRAINING` the same for the ACP agents whose training is an account setting (Cursor, GitHub Copilot, Grok Build, Devin; from each provider's documentation); the catalog sends it as `training`, and the add-provider wizard shows it with a Privacy settings link (key P on the web) on the sign-in step of the web, the iPhone and Android alike. The one place Dreamshift can switch it: OpenRouter requests of its own agent loop and of the AI cost sorter send `provider.data_collection: "deny"` (`OPENROUTER_LOOP_BODY` in `server/runner.ts`, `server/usagelog.ts`); every default OpenRouter model answered with it on 2026-12-26. Tests: `server/training.test.ts`.
