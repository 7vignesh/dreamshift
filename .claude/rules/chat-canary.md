---
paths:
  - "scripts/chat-canary.mjs"
  - "scripts/chat-canary-lib.mjs"
  - "scripts/chat-canary-lib.test.mjs"
  - "scripts/chat-canary.scenarios.json"
  - "scripts/chat-canary-nightly.sh"
  - "scripts/chat-canary-gate.mjs"
  - "scripts/chat-e2e.mjs"
  - "scripts/chat-e2e-fakes.mjs"
  - "server/engines/rawrecord.ts"
  - "shared/contracts/validate.ts"
  - "ios/DreamshiftTests/ChatScenarioTests.swift"
  - "ios/DreamshiftUITests/ChatScenarioUITests.swift"
  - "android/app/src/test/java/dev/taskdesk/mobile/ui/ChatScenarioUiTest.kt"
---

The chat test matrix (docs/chat-canary.md is the spec): the chat scenarios of `scripts/chat-canary.scenarios.json` (text, images and files in, question cards with one pick + note, several picks, a written answer, a question on an option, a done card's next step, media out, a model switch) run in two ways: A done card whose next step has no `description` is not refused: `stepDescription` in `server/tools.ts` fills the line from the step's reply or prompt (Codex left it out, got "Invalid arguments" and ended its turn with no card; `server/nextstep.test.ts`).
1. **Nightly live canary (`scripts/chat-canary.mjs`):** runs against the real models through a test instance of the checkout, one chat per engine, with the apps' own calls (`/reply` with `askId`/`note`, `/explain`, `/next`, `/model`, `/api/upload`, `/media`), recording native raw streams (`TASKDESK_RECORD_RAW_STREAMS`, `server/engines/rawrecord.ts`) and diffing event signatures against `server/engines/fixtures` (`streamDiff` in `chat-canary-lib.mjs`). A used-up plan is skipped, never red (`capacityReason`, `noCapacity`). Every event's `item` is checked against the ChatItem contract (`shared/contracts/validate.ts`, shared with `server/engines/replay.test.ts`). `scripts/chat-canary-nightly.sh` runs in a fresh worktree (`ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm install --frozen-lockfile`), saves `~/.taskdesk/chat-canary/<run>` + `latest`, and publishes a `chat-canary` GitHub commit status when `CANARY_PUBLISH_STATUS=1`. `scripts/chat-canary-gate.mjs` (`gateDecision`) skips green runs with no drift and no open `chat-canary` issue.
2. **PR Web-UI e2e (`scripts/chat-e2e.mjs`, `scripts/chat-e2e-fakes.mjs`):** runs the same catalog on every PR (`ci.yml` `chat-e2e` job) against deterministic fake Ollama/LM-Studio SSE servers through a real test instance and the built web UI in headless Chrome (`scripts/headless.mjs`), checking real uploads, card clicks, `?` explain answers, media preview, handover, contract, loop raw-stream diff, and uploading card screenshots (`chat-e2e-shots`).
3. **Release gate (`canaryGate` in `scripts/release-lib.mjs`, `scripts/release-gh.mjs`, `scripts/release-status.mjs`, `scripts/promote.mjs`, `.github/workflows/promote.yml`):** beta and stable promotions require a green canary with >= 1 pass within the last 24 h (local report or GitHub `chat-canary` commit status) and no open `chat-canary` issue (`--skip-canary` / `skip_canary=true` overrides with maintainer approval). Without a status on the promoted commit, `canaryStatus` walks the branch back by time, not by count: every commit inside the window plus the newest one from before it (the head a run in the window tested when nothing merged since), up to 100, so a busy merge queue cannot push the run out of sight. Every chat bug a scenario could have caught gets one.
