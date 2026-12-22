#!/usr/bin/env bash
# CI (macOS): screenshots of the iPhone app against a real Dreamshift in server mode with its server browser.
# Expects the simulator build in ios/build (see .github/workflows/ios.yml). Writes PNGs to ios-shots/.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/ios-shots"; DATA="$(mktemp -d)"; IP="${SHOTS_IP:-127.0.0.1}"; PORT="${SHOTS_PORT:-5272}"
# The phone listener runs only behind the server's Dreamshift network node, on 127.0.0.1 (server/mobile.ts): the harness
# gives the test server a made-up network (TASKDESK_MESH_CONTROL/NAME, never contacted) so it starts, and the debug
# build's -demoPair (taskdesk://pair?host=127.0.0.1…, Pairing.harnessLink) goes straight to 127.0.0.1 (the only host
# the app allows plain http to). A quick local run: SHOTS_PORT=5282, and
# SHOTS_ONLY=remind for only the Remind me shots.
# SHOTS_ONLY=updating for the list while the server updates itself (and the old-list note, and the sync mark of a slow update).
# SHOTS_ONLY=dark for only the dark mode shots.
# SHOTS_ONLY=bugreport for the bug report sheet, light and dark.
# SHOTS_ONLY=approval or approval-de for only the approval popup shots.
# SHOTS_ONLY=relink for a computer that needs linking again while Settings is already open (no push).
# SHOTS_ONLY=bots for the Chats tab's Later · Scheduled · Archived tiles and a tile's page, the Bots tab (its folder tree,
# also on the in-app demo's projects and teams) and a Bot's tiles, then (on the in-app demo's shared server, -demoTeam)
# Bot settings with company, team, people and owner, and a Bot takeover card offered to the person.
# SHOTS_ONLY=addbutton for New task / New to-do in the bars.
# SHOTS_ONLY=workingchip for the list with Working as its own chip (the person's setting `workingChip`).
# SHOTS_ONLY=issues for the To-dos tab's advanced list (on the in-app demo: by who does it, alone and with a team, by
# status, and one to-do's page).
# SHOTS_ONLY=steps for the agent's step list above the reply box (one line, then open).
# SHOTS_ONLY=stream for the agent's text while it writes (the push stream's delta, AgentText.swift).
# SHOTS_ONLY=imagerefs for a sent message whose "[image #n]" labels show as chips with thumbnails.
# SHOTS_ONLY=preview for the pages an agent opened in the preview, and elements picked in it (Previews.swift).
# SHOTS_ONLY=quote for a reply that quotes an earlier message, and a quote above the reply box.
# SHOTS_ONLY=outbox for a reply that did not get through: "Not sent" with Retry and Edit (MessageOutbox).
# SHOTS_ONLY=store for the raw App Store screenshots: the in-app demo (Demo.swift, DemoLive.swift), the same story as
# Android's. Named store-*; store/compose.py frames them.
# SHOTS_ONLY=german for the app in German (the person's setting `language`), shots named de-*.
# SHOTS_ONLY=pwguide for the Connect a password manager sheets with their Step by step, closed and open, English and German.
# SHOTS_ONLY=projects for the list in projects and a project's page (on the in-app demo).
# SHOTS_ONLY=environments for Settings › Environments as a map, and its Add computer code sheet (-demoJoinCode).
# SHOTS_ONLY=settings for the Settings tab, its Sessions and Profile pages, and Settings in dark mode.
# SHOTS_ONLY=outbox-live for OutboxLiveUITests: a reply sent during a real outage of the server goes out exactly once.
# SHOTS_ONLY=chat-scenarios for ChatScenarioUITests (scripts/chat-canary.scenarios.json, Phase 3).
mkdir -p "$OUT" "$DATA/events"
# SHOTS_DEVICE=<udid>: another simulator (e.g. the iPhone Duo, which needs the iOS 27.1 runtime).
DEV="${SHOTS_DEVICE:-}"
[ -n "$DEV" ] || DEV="$(xcrun simctl list devices available -j | python3 -c 'import json,sys; d=json.load(sys.stdin)["devices"]; print(next(x["udid"] for k,v in d.items() if "iOS" in k for x in v if x["name"].startswith("iPhone 16") or x["name"].startswith("iPhone 17")))')"
xcrun simctl boot "$DEV" || true
xcrun simctl bootstatus "$DEV" -b
xcrun simctl ui "$DEV" appearance light || true
# SHOTS_ONLY=chat-hold runs the chat scroll tests against the in-app demo and saves each pair of screenshots.
if [ "${SHOTS_ONLY:-}" = chat-hold ]; then
  cd "$ROOT/ios"
  result="$DATA/chat.xcresult"
  code=0
  xcodebuild test-without-building -project Dreamshift.xcodeproj -scheme Dreamshift -destination "id=$DEV" \
    -derivedDataPath build -only-testing:DreamshiftUITests/ChatHoldTests -testLanguage en -testRegion US \
    -resultBundlePath "$result" || code=$?
  xcrun xcresulttool export attachments --path "$result" --output-path "$OUT/chat-hold"
  exit "$code"
fi
# SHOTS_ONLY=chat-scroll runs only the scroll tests of ChatListTests (T10 in both lists, T11): a quick check of how
# the chat moves under the finger. The tests' printed lines (the drag trace) go to the log.
if [ "${SHOTS_ONLY:-}" = chat-scroll ]; then
  cd "$ROOT/ios"
  code=0
  result="$DATA/chat-scroll.xcresult"
  rm -rf "$result"
  xcodebuild test-without-building -project Dreamshift.xcodeproj -scheme Dreamshift \
    -destination "id=$DEV" -derivedDataPath build \
    -only-testing:DreamshiftUITests/ChatListTests/testT10ScrollUpMovesWithFinger \
    -only-testing:DreamshiftUITests/ChatListTests/testT10bScrollUpBesideRows \
    -only-testing:DreamshiftUITests/ChatListTests/testT10cScrollUpStack \
    -only-testing:DreamshiftUITests/ChatListTests/testT11SlowDragLeavesBottom \
    -testLanguage en -testRegion US -resultBundlePath "$result" > "$OUT/chat-scroll.log" 2>&1 || code=$?
  grep -E "T10 |error:|' (passed|failed) " "$OUT/chat-scroll.log" || tail -60 "$OUT/chat-scroll.log"
  [ "$code" = 0 ] || node "$ROOT/scripts/ios-test-failures.mjs" "$result" "ChatListTests (scroll)" || true
  xcrun xcresulttool export attachments --path "$result" --output-path "$OUT/chat-scroll" || true
  exit "$code"
fi
# SHOTS_ONLY=chat-list runs ChatHoldTests in both stack and lazy modes plus ChatListTests (lazy mode).
if [ "${SHOTS_ONLY:-}" = chat-list ]; then
  cd "$ROOT/ios"
  code=0
  for mode in 0 1; do
    label=$([ "$mode" = 1 ] && echo lazy || echo stack)
    result="$DATA/chat-hold-$label.xcresult"
    rm -rf "$result"
    TEST_RUNNER_CHAT_LIST="$mode" xcodebuild test-without-building -project Dreamshift.xcodeproj -scheme Dreamshift \
      -destination "id=$DEV" -derivedDataPath build -only-testing:DreamshiftUITests/ChatHoldTests \
      -testLanguage en -testRegion US -resultBundlePath "$result" -quiet || {
        rc=$?; code=$rc
        node "$ROOT/scripts/ios-test-failures.mjs" "$result" "ChatHoldTests ($label)" || true
      }
    xcrun xcresulttool export attachments --path "$result" --output-path "$OUT/chat-hold-$label" || true
  done
  result="$DATA/chat-list.xcresult"
  rm -rf "$result"
  xcodebuild test-without-building -project Dreamshift.xcodeproj -scheme Dreamshift \
    -destination "id=$DEV" -derivedDataPath build -only-testing:DreamshiftUITests/ChatListTests \
    -testLanguage en -testRegion US -resultBundlePath "$result" -quiet || {
      rc=$?; code=$rc
      node "$ROOT/scripts/ios-test-failures.mjs" "$result" "ChatListTests (lazy)" || true
    }
  xcrun xcresulttool export attachments --path "$result" --output-path "$OUT/chat-list-tests" || true
  exit "$code"
fi
# SHOTS_ONLY=typing-ab runs TypingPerfTests in stack vs lazy mode on the same runner and prints the A/B summary.
if [ "${SHOTS_ONLY:-}" = typing-ab ]; then
  cd "$ROOT/ios"
  xcrun simctl spawn "$DEV" log stream --style compact --predicate 'subsystem == "typingprobe"' > "$OUT/typing.log" 2>&1 &
  log_pid=$!
  trap 'kill "$log_pid" 2>/dev/null || true' EXIT
  sleep 2
  result="$DATA/typing-ab.xcresult"
  rm -rf "$result"
  code=0
  TEST_RUNNER_CHAT_LIST="${CHAT_LIST:-ab}" xcodebuild test-without-building -project Dreamshift.xcodeproj -scheme Dreamshift \
    -destination "id=$DEV" -derivedDataPath build -only-testing:DreamshiftUITests/TypingPerfTests \
    -test-iterations "${TYPING_ITERS:-2}" -testLanguage en -testRegion US -resultBundlePath "$result" || code=$?
  sleep 2
  kill "$log_pid" 2>/dev/null || true
  wait "$log_pid" 2>/dev/null || true
  echo "### Typing A/B (stack vs lazy)" | tee "$OUT/typing-ab.md"
  node "$ROOT/scripts/ios-typing-summary.mjs" "$OUT/typing.log" | tee -a "$OUT/typing-ab.md"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then cat "$OUT/typing-ab.md" >> "$GITHUB_STEP_SUMMARY"; fi
  xcrun xcresulttool export attachments --path "$result" --output-path "$OUT/typing-ab" || true
  exit "$code"
fi
# The person's settings. Always a finished welcome tour (onboardedAt) and a name: without them the app puts the
# tour ("What should Dreamshift call you?", OnboardingGate in OnboardingView.swift) over every shot.
EXTRA='{}'
[ "${SHOTS_ONLY:-}" = workingchip ] && EXTRA='{"workingChip":true}'
[[ "${SHOTS_ONLY:-}" = german || "${SHOTS_ONLY:-}" = approval-de ]] && EXTRA='{"language":"de"}'
# SHOTS_ONLY=models: the model picker (ModelPicker.swift) on ♥ with a favourite, and on the Claude tab; New task's Model row.
[ "${SHOTS_ONLY:-}" = models ] && EXTRA='{"favorites":[{"provider":"claude","model":"haiku"}]}'
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ name: "Sam", onboardedAt: Date.now(), ...JSON.parse(process.argv[2]) }))' "$DATA/settings.json" "$EXTRA"
NOW=$(($(date +%s) * 1000))
cat > "$DATA/tasks.json" <<JSON
[{"id":"demo-ask","title":"Forward Claude account mails","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"ask","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$NOW,"queue":[],"lastMode":"wait"},
 {"id":"demo-multi","title":"Pick the launch channels","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"ask","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 1000)),"queue":[],"lastMode":"wait"},
 {"id":"demo-text","title":"Name the new workspace","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"ask","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 500)),"queue":[],"lastMode":"wait"},
 {"id":"demo-remind-done","title":"Telnyx number port","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"done","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 3000)),"queue":[],"lastMode":"wait"},
 {"id":"demo-remind-only","title":"Programm fürs Sommerfest ablegen","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"done","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 3500)),"queue":[],"lastMode":"wait"},
 {"id":"demo-remind-ask","title":"Stripe payout question","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"ask","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 4000)),"queue":[],"lastMode":"wait"},
 {"id":"demo-done-behind","title":"Ship the release notes","pins":{"":$((NOW - 50000))},"cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"done","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 5000)),"queue":[],"lastMode":"wait"},
 {"id":"demo-done-todo","title":"Renew the TLS certificate","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"done","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 6000)),"queue":[],"lastMode":"wait"},
 {"id":"demo-workflow-busy","title":"Outbound calls (cleanup on 5 Dec)","cwd":"$HOME/Source/taskdesk","model":"opus","status":"working","busy":false,"pending":null,"sessionId":"demo-s3","autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 2200)),"queue":[],"lastMode":"continue","workflow":{"jobs":[{"id":"j1","cron":"0 9 5 12 *","prompt":"Clean up the test calls.","nextRunAt":$((NOW + 600000000))}]}},
 {"id":"demo-workflow-idle","title":"Inbox cleanup 3x daily","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":null,"sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 9700)),"queue":[],"lastMode":"continue","workflow":{"jobs":[{"id":"j2","cron":"0 8,13,18 * * *","prompt":"Clean up the inbox.","nextRunAt":$((NOW + 3600000))}]}},
 {"id":"demo-queued","title":"Wait for the CI run","cwd":"$HOME/Source/taskdesk","model":"opus","status":"working","busy":true,"pending":null,"sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 2500)),"queue":[],"lastMode":"continue"},
 {"id":"demo-side","title":"Invoice CSV export","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"done","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 7000)),"queue":[],"lastMode":"wait"},
 {"id":"demo-dock","title":"Pick the workspace region","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"ask","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 9000)),"queue":[],"lastMode":"wait"},
 {"id":"demo-name","title":"Name the new workspace","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"ask","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 9100)),"queue":[],"lastMode":"wait"},
 {"id":"demo-long","title":"Rotate the API keys","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"done","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 9900)),"queue":[],"lastMode":"wait"},
 {"id":"demo-tls","title":"Renew the TLS certificate of the API host and the staging host before Friday","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"done","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 8000)),"queue":[],"lastMode":"wait","openTodos":[{"i":0,"text":"Approve the DNS change in the registrar"}]},
 {"id":"demo-suggest","title":"Billing page redesign","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"ask","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 8500)),"queue":[],"lastMode":"wait"},
 {"id":"demo-now1","title":"Migrate the staging database","pins":{"":$((NOW - 40000))},"cwd":"$HOME/Source/taskdesk","model":"opus","status":"working","busy":false,"pending":null,"sessionId":"demo-s1","autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 1500)),"queue":[],"lastMode":"continue","now":{"text":"Copying tables 4 of 9","step":2,"of":5}},
 {"id":"demo-now2","title":"Fix the login redirect","cwd":"$HOME/Source/taskdesk","model":"opus","status":"working","busy":false,"pending":null,"sessionId":"demo-s2","autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 1800)),"queue":[],"lastMode":"continue","now":{"text":"Running the tests","step":4,"of":6}},
 {"id":"demo-archived-todo","title":"Forward the invoice","cwd":"$HOME/Source/taskdesk","model":"opus","status":"archived","busy":false,"pending":null,"sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 90000)),"archivedAt":$((NOW - 90000)),"queue":[],"lastMode":"wait","openTodos":[{"i":0,"text":"Forward the invoice to accounting"}]},
 {"id":"demo-limit","title":"Translate the help pages","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"limit","limitResetsAt":$((NOW + 7200000)),"sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 9500)),"queue":[],"lastMode":"continue"},
 {"id":"demo-login","title":"Write the onboarding e-mails","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"limit","limitLogin":true,"sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 9800)),"queue":[],"lastMode":"continue"},
 {"id":"demo-done","title":"Clean up the demo data","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"done","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 2000)),"queue":[],"lastMode":"wait"},
 {"id":"demo-answered","title":"Release v0.3.2","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"reply","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 9990)),"queue":[],"lastMode":"continue"},
 {"id":"demo-approval","title":"Release Acme API v0.2.7","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"ask","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 200)),"queue":[],"lastMode":"wait"},
 {"id":"demo-reply","title":"Staging certificate","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"reply","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 9995)),"queue":[],"lastMode":"continue"},
 {"id":"demo-bot","title":"📈 Outbound Manager","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":null,"sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 9600)),"queue":[],"lastMode":"continue","workflow":{"jobs":[{"id":"b1","cron":"0 8,13,18 * * 1-5","prompt":"Daily routine.","nextRunAt":$((NOW + 5400000)),"fresh":true}]},"bot":{"name":"Outbound Manager","face":"📈","job":"Run our outbound: find the right customers, keep the sending healthy and book meetings.","budget":150,"level":1,"dir":"/tmp","since":$NOW,"metric":{"text":"warm-up day 9/21 · ICP v2 ready","at":$NOW},"spends":[{"at":$NOW,"usd":36,"what":"3 domains, Example Registrar"}]}},
 {"id":"demo-bot-ask","title":"OSS Manager","cwd":"$HOME/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"ask","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":$NOW,"updatedAt":$((NOW - 300)),"queue":[],"lastMode":"wait","workflow":{"jobs":[{"id":"b2","cron":"0 */4 * * *","prompt":"Watch routine.","nextRunAt":$((NOW + 7200000)),"fresh":true}]},"bot":{"name":"OSS Manager","face":"g:ghost:blue","job":"Keep the open-source repo healthy: issues, PRs, forks, releases.","budget":0,"level":1,"dir":"/tmp","since":$NOW,"metric":{"text":"3 PRs reviewed · 2 forks welcomed","at":$NOW}}}]
JSON
cat > "$DATA/events/demo-bot.jsonl" <<JSON
{"id":"bt1","at":$((NOW - 60000)),"kind":"assistant","text":"Wake-up done: warm-up day 9 of 21, inbox placement 96 %. ICP v2 is in icp.md."}
JSON
cat > "$DATA/events/demo-bot-ask.jsonl" <<JSON
{"id":"bq1","at":$NOW,"kind":"ask","question":"Add a GOVERNANCE.md to the repo?","context":"Two contributors asked who decides on merges.","options":[{"label":"Yes, draft it"},{"label":"Not now"}],"links":[],"commands":[]}
JSON
cat > "$DATA/events/demo-ask.jsonl" <<JSON
{"id":"e1","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Set up forwarding for the Claude account mails."}
{"id":"e2","at":$NOW,"kind":"ask","question":"Please sign in to Example in the server browser","context":"The forwarding rule needs the admin console. Sign in there once; the agent goes on from that session.","options":[{"label":"Signed in"},{"label":"Skip this step"}],"browser":"https://example.com/"}
JSON
# An approval card: a passkey OK on another site's page (server/approval.ts). The check address never answers, so it stays open.
cat > "$DATA/events/demo-approval.jsonl" <<JSON
{"id":"ap1","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Ship v0.2.7 to production."}
{"id":"ap2","at":$NOW,"kind":"ask","question":"Approve the production release v0.2.7","context":"The deploy job waits up to 30 min for a passkey OK of tag v0.2.7.","options":[{"label":"Approved","reply":"Approved."}],"links":[],"commands":[],"approval":{"url":"https://example.com/?r=demo","label":"Production release v0.2.7","check":"https://example.invalid/api/proof/demo"}}
JSON
# Several options or next steps at once: a question with three options, and a done card with three next steps
# below an older done card whose two steps were sent together (chosenMany).
cat > "$DATA/events/demo-multi.jsonl" <<JSON
{"id":"m1","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Where should the launch post go?"}
{"id":"m2","at":$NOW,"kind":"ask","multi":true,"question":"Which channels should get the launch post?","context":"The text is ready. Pick one, or tick several and send them together.","options":[{"label":"Blog","reply":"Post it on the blog","description":"Long version with screenshots"},{"label":"Newsletter","reply":"Send it in the newsletter"},{"label":"Social","reply":"Post the short version on social","description":"Three lines and the video"}],"links":[],"commands":[]}
JSON
cat > "$DATA/events/demo-reply.jsonl" <<JSON
{"id":"rp1","at":$((NOW - 30000)),"kind":"user","by":"person","text":"Is the staging certificate still valid?"}
{"id":"rp2","at":$((NOW - 20000)),"kind":"assistant","text":"Yes. The staging certificate is valid until 14 February 2027, and auto-renewal is on, so nothing to do."}
JSON
cat > "$DATA/events/demo-answered.jsonl" <<JSON
{"id":"an1","at":$((NOW - 90000)),"kind":"user","by":"person","text":"Check the staging deploy and tell me if we can release."}
{"id":"an2","at":$((NOW - 85000)),"kind":"assistant","text":"Staging is green. Release notes are drafted."}
{"id":"an3","at":$((NOW - 80000)),"kind":"ask","question":"Release v0.3.2 to production now?","context":"All checks on staging passed. 4 PRs go out.","options":[{"label":"Release now (Recommended)","reply":"Release now"},{"label":"Wait until Monday"}],"links":[],"commands":[],"answered":true}
{"id":"an4","at":$((NOW - 75000)),"kind":"user","by":"person","text":"Release now\n\nbut post the release notes in #general first"}
{"id":"an5","at":$((NOW - 70000)),"kind":"assistant","text":"Posted the notes in #general and released v0.3.2. Production is healthy."}
{"id":"an6","at":$((NOW - 60000)),"kind":"ask","question":"Delete the old staging snapshot (12 GB)?","options":[{"label":"Delete it"},{"label":"Keep it"}],"links":[],"commands":[],"answered":true,"closed":"Replaced by a newer card."}
{"id":"an7","at":$((NOW - 55000)),"kind":"ask","question":"Which snapshots should go: the October ones or all before v0.3?","options":[{"label":"October only"},{"label":"All before v0.3"}],"links":[],"commands":[],"answered":true}
{"id":"an8","at":$((NOW - 50000)),"kind":"user","by":"person","text":"Keep everything until the audit is done. Ask me again in January."}
{"id":"an9","at":$((NOW - 45000)),"kind":"assistant","text":"Got it: all snapshots stay. I set a reminder for January."}
JSON
cat > "$DATA/events/demo-done.jsonl" <<JSON
{"id":"d1","at":$((NOW - 120000)),"kind":"user","by":"person","text":"Clean up the demo data."}
{"id":"d2","at":$((NOW - 90000)),"kind":"done","summary":"Removed the old demo tasks.","links":[],"nextSteps":[{"label":"Check the archive","kind":"here","reply":"Check the archive"},{"label":"Rename the folder","kind":"here","reply":"Rename the folder"},{"label":"Write the changelog","kind":"here","reply":"Write the changelog"}],"chosen":0,"chosenMany":[0,2]}
{"id":"d3","at":$((NOW - 80000)),"kind":"user","by":"person","text":"Picked several next steps at once. Do all of them: 1. Check the archive 2. Write the changelog"}
{"id":"d4","at":$NOW,"kind":"done","summary":"Archive checked and the changelog is written.","links":[],"nextSteps":[{"label":"Tidy the test data","kind":"here","reply":"Tidy the test data","description":"Removes the files under /tmp/demo"},{"label":"Write the docs page","kind":"new","prompt":"Write the docs page for the demo data."},{"label":"Run the checks again","kind":"here","reply":"Run the checks again"}]}
JSON
# A reply sent while the agent works and not read yet: Queued, Send now, Cancel.
cat > "$DATA/events/demo-queued.jsonl" <<JSON
{"id":"qq1","at":$((NOW - 120000)),"kind":"user","by":"person","text":"Wait for the CI run and tell me when it is green."}
{"id":"qq2","at":$((NOW - 90000)),"kind":"tool","name":"Bash","summary":"Watching the CI run"}
{"id":"qq3","at":$NOW,"kind":"user","by":"person","text":"What is the status?","queued":true,"mode":"continue"}
JSON
# Remind me: a done card with the agent's own remind step, a question card with a remind option; both get the row.
cat > "$DATA/events/demo-remind-done.jsonl" <<JSON
{"id":"r1","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Telnyx answered the ticket. Check what they need."}
{"id":"r2","at":$NOW,"kind":"done","summary":"Re-sent the signed LOA to Telnyx support. Their review window ends **Monday**.","links":[],"nextSteps":[{"label":"Check Telnyx again Monday","kind":"remind","at":"mon 9:00","reply":"Check the Telnyx ticket again.","description":"When their review ends, I look at the ticket and go on."},{"label":"Write to their sales contact","kind":"here","reply":"Write to the Telnyx sales contact."}]}
JSON
# A done card with only a remind step, a long label and a time in words ("tomorrow 9:00", the time the server read in
# atMs): the main button says "Remind me tomorrow 9:00" and lets Archive wrap below it on a narrow card.
TOMORROW9=$(python3 -c 'import datetime as d; t=d.datetime.now()+d.timedelta(days=1); print(int(t.replace(hour=9,minute=0,second=0,microsecond=0).timestamp()*1000))')
cat > "$DATA/events/demo-remind-only.jsonl" <<JSON
{"id":"ro1","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Leg das Programm im Projektordner ab."}
{"id":"ro2","at":$NOW,"kind":"done","summary":"Das Programm liegt unter **Sommerfest/Entwürfe**, zusammen mit dem Lageplan. Die beiden Bühnenzeiten warten noch auf die Bestätigung.","links":[{"label":"Programm (PDF in Drive)","url":"https://example.com/report"},{"label":"Lageplan für das Sommerfest im Park","url":"https://example.com/map"}],"todos":[{"text":"Programm mit der Veranstaltungsleitung abstimmen","done":false}],"nextSteps":[{"label":"Bühnenzeiten morgen prüfen und aktualisieren","kind":"remind","at":"tomorrow 9:00","atMs":$TOMORROW9,"reply":"Prüf die Bühnenzeiten."}]}
JSON
cat > "$DATA/events/demo-remind-ask.jsonl" <<JSON
{"id":"s1","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Why is the payout on hold?"}
{"id":"s2","at":$NOW,"kind":"ask","question":"Stripe asked for a bank statement. Did you upload it?","context":"The payout is on hold until Stripe has it.","options":[{"label":"Yes, uploaded","reply":"Yes, I uploaded it."},{"label":"In 2 h, check Stripe","kind":"remind","at":"+2h","reply":"Check whether the payout hold is lifted."}],"links":[],"commands":[]}
JSON
# The person wrote after the open done card: the card folds into its place in the chat, the answer shows at the
# bottom with a slim bar (status, Show summary, Archive). An "Explain" click does not count.
cat > "$DATA/events/demo-done-behind.jsonl" <<JSON
{"id":"b1","at":$((NOW - 120000)),"kind":"user","by":"person","text":"Publish the release notes for 2.4."}
{"id":"b2","at":$((NOW - 90000)),"kind":"done","summary":"Published the 2.4 release notes on the website. The changelog and the in-app banner link to them.","links":[],"nextSteps":[{"label":"Send the newsletter","kind":"here","reply":"Send the newsletter","description":"Uses the notes as the main story"},{"label":"Post on social","kind":"here","reply":"Post on social"}]}
{"id":"b3","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Did the German version go out too?"}
{"id":"b4","at":$NOW,"kind":"assistant","text":"Yes. The German notes went live at 10:12 with the same links, and the banner switches by the browser language."}
JSON
cat > "$DATA/events/demo-done-todo.jsonl" <<JSON
{"id":"c1","at":$((NOW - 120000)),"kind":"user","by":"person","text":"Renew the TLS certificate before it runs out."}
{"id":"c2","at":$((NOW - 90000)),"kind":"done","summary":"Renewed the certificate for the API host. It is valid until March 2027.","links":[],"todos":[{"text":"Approve the DNS change in the registrar","done":false}],"nextSteps":[]}
{"id":"c3","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Which registrar account is it?"}
{"id":"c4","at":$NOW,"kind":"assistant","text":"The company account at the registrar, the one with the billing mail. The DNS change waits there for your OK."}
JSON
# A task that waits for a usage limit, and one that waits for an expired Claude login: the limit row.
cat > "$DATA/events/demo-limit.jsonl" <<JSON
{"id":"u1","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Translate the help pages into German."}
{"id":"u2","at":$((NOW - 30000)),"kind":"assistant","text":"Translated 6 of 14 pages."}
JSON
cat > "$DATA/events/demo-login.jsonl" <<JSON
{"id":"o1","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Write the three onboarding e-mails."}
{"id":"o2","at":$((NOW - 30000)),"kind":"assistant","text":"The first e-mail is drafted."}
JSON
cat > "$DATA/events/demo-side.jsonl" <<JSON
{"id":"x1","at":$((NOW - 120000)),"kind":"user","by":"person","text":"Add a CSV export to the invoice list."}
{"id":"x2","at":$((NOW - 110000)),"kind":"assistant","text":"Added an **Export CSV** button next to the filters. It exports the rows that match the filter."}
{"id":"x3","at":$((NOW - 100000)),"kind":"user","by":"person","text":"Which date format does the export use?","mode":"wait"}
{"id":"x4","at":$((NOW - 95000)),"kind":"tool","name":"Read","summary":"Read export.ts"}
{"id":"x5","at":$((NOW - 90000)),"kind":"assistant","text":"ISO 8601 (2026-11-24). Spreadsheets read it in every locale, and it sorts as text."}
{"id":"x6","at":$((NOW - 80000)),"kind":"user","by":"person","text":"Also add the export to the keyboard menu."}
{"id":"x7","at":$((NOW - 70000)),"kind":"done","summary":"The export is in the keyboard menu too (Export invoices). Tests pass.","links":[],"nextSteps":[]}
JSON
# An open question: a text field as the main action, the options below as "Or pick one". The tool event's string
# `input` must not break the chat's decoding.
cat > "$DATA/events/demo-text.jsonl" <<JSON
{"id":"t1","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Set up the new workspace."}
{"id":"t2","at":$((NOW - 30000)),"kind":"tool","name":"Bash","summary":"Listed the workspaces","input":"ls workspaces"}
{"id":"t3","at":$NOW,"kind":"ask","question":"What should the new workspace be called?","context":"It shows in the sidebar and in every invite.","input":{"placeholder":"A short name, e.g. Acme Support"},"options":[{"label":"Use the company name","reply":"Use the company name"}],"links":[],"commands":[]}
JSON
# The new cards (docs/cards.md): one open question in the dock (options and a command; in another task a
# written-answer card), a done card
# with a to-do and several next steps, a "Dreamshift suggests" bar.
cat > "$DATA/events/demo-dock.jsonl" <<JSON
{"id":"k1","at":$((NOW - 120000)),"kind":"user","by":"person","text":"Set up the new workspace for the support team."}
{"id":"k2","at":$((NOW - 100000)),"kind":"tool","name":"Bash","summary":"Created the team"}
{"id":"k3","at":$((NOW - 90000)),"kind":"tool","name":"Bash","summary":"Created the default inbox"}
{"id":"k4","at":$((NOW - 80000)),"kind":"assistant","text":"I created the team and the default inbox. One thing only you can decide:"}
{"id":"k5","at":$((NOW - 70000)),"kind":"ask","question":"Should the workspace use the US region?","context":"Most customers are in the US, and Virginia is closest to them. Moving later takes a maintenance window of about an hour.","options":[{"label":"EU","reply":"Use the EU region"},{"label":"US","reply":"Use the US region"},{"label":"Tomorrow 9:00","kind":"remind","at":"+18h","reply":"Ask me about the region again."}],"links":[],"commands":[{"label":"Check the regions","command":"fly regions list"}]}
JSON
cat > "$DATA/events/demo-name.jsonl" <<JSON
{"id":"n1","at":$((NOW - 120000)),"kind":"user","by":"person","text":"Set up the new workspace for the support team."}
{"id":"n2","at":$((NOW - 100000)),"kind":"tool","name":"Bash","summary":"Created the team"}
{"id":"n3","at":$((NOW - 60000)),"kind":"ask","question":"What should the new workspace be called?","context":"It shows in the sidebar and in every invite.","input":{"placeholder":"A short name, e.g. Acme Support"},"options":[],"links":[],"commands":[]}
JSON
# A long chat that ends in a done card: the card scrolls with the chat (the gesture test, SHOTS_ONLY=gestures TASK=demo-long).
{
  echo '{"id":"k0","at":'$((NOW - 900000))',"kind":"user","by":"person","text":"Rotate the API keys of all services and update the secrets."}'
  for i in $(seq 1 12); do
    echo '{"id":"ka'$i'","at":'$((NOW - 800000 + i * 1000))',"kind":"assistant","text":"Service '$i': the old key is revoked, the new one is in the secret store, and the deploy picked it up. The health check is green again after the restart."}'
    echo '{"id":"kt'$i'","at":'$((NOW - 800000 + i * 1000 + 500))',"kind":"tool","name":"Bash","summary":"Rotated key '$i'"}'
  done
  echo '{"id":"kd","at":'$((NOW - 10000))',"kind":"done","summary":"Rotated the keys of all 12 services. Every service is healthy with its new key, the old keys are revoked, and the secret store has the new values.","links":[],"nextSteps":[{"label":"Rotate the staging keys too","kind":"here","reply":"Rotate the staging keys too.","description":"Same steps for staging."},{"label":"Schedule the next rotation","kind":"remind","at":"2027-02-25T09:00:00+01:00"}]}'
} > "$DATA/events/demo-long.jsonl"
cat > "$DATA/events/demo-tls.jsonl" <<JSON
{"id":"l1","at":$((NOW - 120000)),"kind":"user","by":"person","text":"Renew the TLS certificate of the API host before it runs out."}
{"id":"l2","at":$((NOW - 100000)),"kind":"tool","name":"Bash","summary":"Ran certbot"}
{"id":"l3","at":$((NOW - 90000)),"kind":"done","summary":"Renewed the certificate for **api.example.com**, valid until March 2027. The old one is revoked. Staging still uses the old chain, and the monitoring check needs the new fingerprint before Friday.","links":[{"label":"SSL check","url":"https://www.ssllabs.com/ssltest/"}],"todos":[{"text":"Approve the DNS change in the registrar","done":false}],"nextSteps":[{"label":"Renew staging too","kind":"here","reply":"Renew the staging certificate too.","description":"Same steps for staging, about 5 minutes."},{"label":"Automate renewals","kind":"new","prompt":"Automate the certificate renewals.","description":"A separate task: a cron job plus an alert."},{"label":"Update the monitoring","kind":"here","reply":"Update the monitoring fingerprint."},{"label":"Check expiry in March","kind":"remind","at":"2027-03-01T09:00:00+01:00"}]}
JSON
cat > "$DATA/events/demo-suggest.jsonl" <<JSON
{"id":"g1","at":$((NOW - 120000)),"kind":"user","by":"person","text":"Redesign the billing page, and also look at the invoice e-mails."}
{"id":"g2","at":$((NOW - 90000)),"kind":"assistant","text":"The billing page is done. The invoice e-mails are a separate piece of work."}
{"id":"g3","at":$((NOW - 80000)),"kind":"ask","question":"Split the invoice e-mails into their own task?","options":[{"label":"Split"},{"label":"Keep together"}],"links":[],"commands":[],"proposal":{"kind":"split"}}
JSON
cat > "$DATA/events/demo-now1.jsonl" <<JSON
{"id":"w1","at":$((NOW - 60000)),"kind":"user","by":"person","text":"Migrate the staging database to the new cluster."}
{"id":"w2","at":$((NOW - 30000)),"kind":"tool","name":"Bash","summary":"Copying tables"}
JSON
# The agent's step list (Claude Code's TaskCreate/TaskUpdate; the phone builds it with Plan.swift): step 4 of 6.
{
  echo '{"id":"v1","at":'$((NOW - 60000))',"kind":"user","by":"person","text":"Fix the redirect after the login."}'
  i=0
  for s in "Reproduce the redirect loop|Reproducing the loop" "Find where the return URL is lost|Finding the lost URL" "Keep the return URL in the session|Keeping the return URL" "Run the tests|Running the tests" "Check it in the browser|Checking it in the browser" "Open the pull request|Opening the pull request"; do
    i=$((i + 1))
    echo '{"id":"vc'$i'","at":'$((NOW - 50000 + i))',"kind":"tool","name":"TaskCreate","summary":"'"${s%%|*}"'","input":"{\"subject\":\"'"${s%%|*}"'\",\"activeForm\":\"'"${s#*|}"'\"}","result":"Task #'$i' created successfully"}'
  done
  for n in 1 2 3; do
    echo '{"id":"vu'$n'","at":'$((NOW - 40000 + n))',"kind":"tool","name":"TaskUpdate","summary":"{\"taskId\":\"'$n'\",\"status\":\"completed\"}","input":"{\"taskId\":\"'$n'\",\"status\":\"completed\"}"}'
  done
  echo '{"id":"vu4","at":'$((NOW - 30000))',"kind":"tool","name":"TaskUpdate","summary":"{\"taskId\":\"4\",\"status\":\"in_progress\"}","input":"{\"taskId\":\"4\",\"status\":\"in_progress\"}"}'
} > "$DATA/events/demo-now2.jsonl"
cat > "$DATA/events/demo-archived-todo.jsonl" <<JSON
{"id":"a1","at":$((NOW - 120000)),"kind":"user","by":"person","text":"Get the invoice from the supplier."}
{"id":"a2","at":$((NOW - 100000)),"kind":"done","summary":"Downloaded the invoice.","links":[],"todos":[{"text":"Forward the invoice to accounting","done":false}],"nextSteps":[]}
JSON
# A message with two images named in its text ("[image #n]", web/imagerefs.ts): the chips with their thumbnails.
mkdir -p "$DATA/uploads/demo"
python3 - "$DATA/uploads/demo" <<'PY'
import sys, zlib, struct
def png(path, w, h, color):
    rows = b''.join(b'\0' + bytes(color) * w for _ in range(h))
    chunk = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    open(path, 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b''))
png(sys.argv[1] + '/signup.png', 480, 120, (64, 120, 220))
png(sys.argv[1] + '/mobile.png', 480, 100, (240, 169, 64))
PY
tasks_add='{"id":"demo-imgref","title":"Fix the signup layout","cwd":"'"$HOME"'/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":null,"sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":'$NOW',"updatedAt":'$((NOW - 9990))',"queue":[],"lastMode":"continue"}'
python3 -c 'import json,sys; p=sys.argv[1]; t=json.load(open(p)); t.append(json.loads(sys.argv[2])); json.dump(t, open(p, "w"))' "$DATA/tasks.json" "$tasks_add"
python3 -c 'import json,sys; d=sys.argv[1]; print(json.dumps({"id":"r1","at":int(sys.argv[2]),"kind":"user","by":"person","text":"The button in [image #1] is cut off, and on the phone [image #2] the form is too wide.\n\nAttached files (open them with the Read tool):\n- "+d+"/signup.png (image #1)\n- "+d+"/mobile.png (image #2)"}))' "$DATA/uploads/demo" $((NOW - 60000)) > "$DATA/events/demo-imgref.jsonl"
# The preview (Previews.swift): a task with three pages the agent opened (Dreamshift's own file preview, a web page,
# a dev server on the person's computer) and a message with two elements picked in the preview (web/picker.ts).
PV_TOKEN=demoPreviewToken0123456
mkdir -p "$DATA/preview-demo"
cat > "$DATA/preview-demo/index.html" <<'HTML'
<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pricing page v2</title>
<style>body{font:16px -apple-system,system-ui;margin:0;background:#fafaf8;color:#1c1917}header{padding:28px 20px 8px}h1{font-size:26px;margin:0 0 6px}
p{color:#645d57;margin:0}.plans{display:grid;gap:14px;padding:20px}.plan{background:#fff;border:1px solid #e7e4de;border-radius:14px;padding:18px}
.plan b{font-size:28px}.plan.pro{border:2px solid #1c1917}a.btn{display:inline-block;margin-top:12px;padding:10px 18px;border-radius:10px;background:#1c1917;color:#fff;text-decoration:none}</style></head>
<body><header><h1>Simple pricing</h1><p>Start free. Upgrade when your team grows.</p></header><div class="plans">
<div class="plan"><div>Starter</div><b>$0</b><p>One project, community support.</p><a class="btn" href="#">Start free</a></div>
<div class="plan pro"><div>Team</div><b>$24</b> / month<p>Unlimited projects, SSO, priority support.</p><a class="btn" href="#">Try Team</a></div>
</div></body></html>
HTML
python3 -c 'import json,sys; p=sys.argv[1]; json.dump([{"token":sys.argv[2],"task":"demo-preview","root":sys.argv[3],"at":int(sys.argv[4])}], open(p,"w"))' "$DATA/previews.json" "$PV_TOKEN" "$DATA/preview-demo" "$NOW"
tasks_add='{"id":"demo-preview","title":"Redesign the pricing page","cwd":"'"$HOME"'/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"reply","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":'$NOW',"updatedAt":'$((NOW - 9980))',"queue":[],"lastMode":"continue","previews":[{"url":"/preview/'$PV_TOKEN'/index.html","label":"Pricing page v2","at":'$((NOW - 120000))'},{"url":"https://example.com/","label":"","at":'$((NOW - 3600000))'},{"url":"http://localhost:5173/pricing","label":"Dev server","at":'$((NOW - 172800000))'}]}'
python3 -c 'import json,sys; p=sys.argv[1]; t=json.load(open(p)); t.append(json.loads(sys.argv[2])); json.dump(t, open(p, "w"))' "$DATA/tasks.json" "$tasks_add"
python3 - "$DATA/uploads/demo" "$NOW" "$PV_TOKEN" > "$DATA/events/demo-preview.jsonl" <<'PY'
import json, sys
d, now, tok = sys.argv[1], int(sys.argv[2]), sys.argv[3]
page = "Pricing page v2 · http://127.0.0.1:5272/preview/" + tok + "/index.html"
block = "\n".join([
  "Elements picked in the preview (each one's screenshot is the image named):",
  '- [image #1]: <a class="btn"> "Try Team"', "  page: " + page, "  selector: div.plan.pro > a.btn",
  "  react: <PlanCard> in <Pricing> · written at web/Pricing.tsx:42:9", "  path: body > div.plans > div.plan.pro > a.btn",
  "  box: 96×40 px at 20,310 in a 390×844 viewport @3x", '  html: <a class="btn" href="#">Try Team</a>',
  '- [image #2]: <div class="plan"> "Starter $0 One project, community support."', "  page: " + page, "  selector: div.plans > div.plan",
  "  path: body > div.plans > div.plan", "  box: 350×160 px at 20,120 in a 390×844 viewport @3x", '  html: <div class="plan">…</div>',
])
text = "Make [image #1] the same width as the button in [image #2], and give the Team plan a small badge.\n\n" + block + \
  "\n\nAttached files (open them with the Read tool):\n- " + d + "/signup.png (image #1)\n- " + d + "/mobile.png (image #2)"
print(json.dumps({"id":"pv1","at":now - 300000,"kind":"user","by":"person","text":"Redesign the pricing page: two plans, the Team plan stands out."}))
print(json.dumps({"id":"pv2","at":now - 200000,"kind":"assistant","text":"The new pricing page is ready. I opened it in the preview."}))
print(json.dumps({"id":"pv3","at":now - 60000,"kind":"user","by":"person","text":text}))
print(json.dumps({"id":"pv4","at":now - 30000,"kind":"assistant","text":"Done: both buttons are 120 px wide now, and the Team plan has a **Popular** badge."}))
PY
# Reply to one message (web/quote.ts): a reply that quotes the agent's message, and a quote above the reply box.
tasks_add='{"id":"demo-quote","title":"Renew the TLS certificates","cwd":"'"$HOME"'/Source/taskdesk","model":"opus","status":"input","busy":false,"pending":"reply","sessionId":null,"autoTurns":0,"costUsd":0,"createdAt":'$NOW',"updatedAt":'$((NOW - 9980))',"queue":[],"lastMode":"continue"}'
python3 -c 'import json,sys; p=sys.argv[1]; t=json.load(open(p)); t.append(json.loads(sys.argv[2])); json.dump(t, open(p, "w"))' "$DATA/tasks.json" "$tasks_add"
cat > "$DATA/events/demo-quote.jsonl" <<JSON
{"id":"q1","at":$((NOW - 300000)),"kind":"user","by":"person","text":"Renew the TLS certificates on staging and production."}
{"id":"q2","at":$((NOW - 240000)),"kind":"assistant","text":"Staging is renewed. Production uses a different chain: the old intermediate is still on 3 hosts.\n\nShall I swap the chain on those hosts first, or renew production as it is?"}
{"id":"q3","at":$((NOW - 120000)),"kind":"user","by":"person","text":"[Replying to the agent's message]\n> Staging is renewed. Production uses a different chain: the old intermediate is still on 3 hosts.\n> Shall I swap the chain on those hosts first, or renew production as it is?\n\nSwap the chain first, then renew."}
{"id":"q4","at":$((NOW - 60000)),"kind":"assistant","text":"Done: the 3 hosts have the new chain and production is renewed. The monitoring shows the new fingerprint."}
JSON
# Phase 3 chat scenario fixtures (scripts/chat-canary.scenarios.json, ChatScenarioUITests): real PNGs and one task per
# scenario kind so simulator UI tests exercise every card type, tap, explain, media preview and handover end to end.
mkdir -p "$DATA/uploads/canary"
python3 - "$DATA/uploads/canary" <<'PY'
import sys, zlib, struct
def png(path, w, h, color):
    rows = b''.join(b'\0' + bytes(color) * w for _ in range(h))
    chunk = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    open(path, 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b''))
png(sys.argv[1] + '/red.png', 96, 96, (220, 20, 20))
png(sys.argv[1] + '/canary.png', 160, 120, (30, 90, 220))
open(sys.argv[1] + '/word.txt', 'w').write('Chat canary file.\nThe code word is ZEBRA-4417.\n')
PY
python3 - "$DATA" "$HOME" "$NOW" <<'PY'
import json, os, sys
data, home, now = sys.argv[1], sys.argv[2], int(sys.argv[3])
up = os.path.join(data, 'uploads', 'canary')
cwd = os.path.join(home, 'Source', 'taskdesk')
def mk(tid, title, pending, offset):
    return {
        "id": tid, "title": title, "cwd": cwd, "model": "opus", "status": "input",
        "busy": False, "pending": pending, "sessionId": None, "autoTurns": 0, "costUsd": 0,
        "createdAt": now, "updatedAt": now - offset, "queue": [], "lastMode": "wait",
    }
tasks_path = os.path.join(data, 'tasks.json')
tasks = json.load(open(tasks_path))
tasks.extend([
    mk("canary-text", "Canary: plain text", "done", 20001),
    mk("canary-attachments", "Canary: image and file", "done", 20002),
    mk("canary-ask-single", "Canary: single option", "ask", 20003),
    mk("canary-ask-multi", "Canary: multi option", "ask", 20004),
    mk("canary-ask-input", "Canary: written answer", "ask", 20005),
    mk("canary-ask-explain", "Canary: explain option", "ask", 20006),
    mk("canary-ask-fields", "Canary: form fields", "ask", 20007),
    mk("canary-ask-commands", "Canary: run command", "ask", 20008),
    mk("canary-decisions-stack", "Canary: decision stack", "ask", 20009),
    mk("canary-done-next", "Canary: done next step", "done", 20010),
    mk("canary-media-out", "Canary: media preview", "done", 20011),
    mk("canary-handover", "Canary: model handover", "done", 20012),
    mk("canary-done-many", "Canary: done two steps", "done", 20013),
    mk("canary-done-plain", "Canary: done plain message", "done", 20014),
])
json.dump(tasks, open(tasks_path, 'w'))
def write_ev(tid, rows):
    with open(os.path.join(data, 'events', f'{tid}.jsonl'), 'w') as f:
        for r in rows:
            f.write(json.dumps(r) + '\n')
write_ev("canary-text", [
    {"id": "ct1", "at": now - 60000, "kind": "user", "by": "person", "text": "Chat canary test."},
    {"id": "ct2", "at": now - 40000, "kind": "assistant", "text": "CANARY-TEXT-41\n\n```sh\necho canary\n```"},
    {"id": "ct3", "at": now - 20000, "kind": "done", "summary": "text ok", "links": [], "nextSteps": []},
])
write_ev("canary-attachments", [
    {"id": "ca1", "at": now - 60000, "kind": "user", "by": "person", "text": f"[image #1] Read image and file.\n\nAttached files (open them with the Read tool):\n- {up}/red.png (image #1)\n- {up}/word.txt"},
    {"id": "ca2", "at": now - 20000, "kind": "done", "summary": "Color: red · Word: ZEBRA-4417", "links": [], "nextSteps": []},
])
write_ev("canary-ask-single", [
    {"id": "cs1", "at": now - 60000, "kind": "user", "by": "person", "text": "Pick a fruit."},
    {"id": "cs2", "at": now - 20000, "kind": "ask", "question": "Canary: pick a fruit", "options": [{"label": "Apple", "reply": "Apple"}, {"label": "Pear", "reply": "Pear"}, {"label": "Plum", "reply": "Plum"}], "links": [], "commands": []},
])
write_ev("canary-ask-multi", [
    {"id": "cm1", "at": now - 60000, "kind": "user", "by": "person", "text": "Pick colors."},
    {"id": "cm2", "at": now - 20000, "kind": "ask", "multi": True, "question": "Canary: pick colors", "options": [{"label": "Red", "reply": "Red"}, {"label": "Green", "reply": "Green"}, {"label": "Blue", "reply": "Blue"}], "links": [], "commands": []},
])
write_ev("canary-ask-input", [
    {"id": "ci1", "at": now - 60000, "kind": "user", "by": "person", "text": "Type the code."},
    {"id": "ci2", "at": now - 20000, "kind": "ask", "question": "Canary: type the code", "input": {"placeholder": "Code"}, "options": [], "links": [], "commands": []},
])
write_ev("canary-ask-explain", [
    {"id": "ce1", "at": now - 60000, "kind": "user", "by": "person", "text": "Which plan?"},
    {"id": "ce2", "at": now - 20000, "kind": "ask", "question": "Canary: which plan?", "options": [{"label": "Plan A", "reply": "Plan A"}, {"label": "Plan B", "reply": "Plan B"}], "qa": [{"id": "q1", "q": "What is Plan A?", "option": 0, "at": now - 15000, "a": "Plan A includes EXPLAIN-OK-62."}], "links": [], "commands": []},
])
write_ev("canary-ask-fields", [
    {"id": "cf1", "at": now - 60000, "kind": "user", "by": "person", "text": "Fill the form."},
    {"id": "cf2", "at": now - 20000, "kind": "ask", "question": "Canary: fill the form", "fields": [{"label": "Workspace", "placeholder": "Name"}, {"label": "Code", "placeholder": "1234", "kind": "code"}], "options": [], "links": [], "commands": []},
])
write_ev("canary-ask-commands", [
    {"id": "cc1", "at": now - 60000, "kind": "user", "by": "person", "text": "Run the check."},
    {"id": "cc2", "at": now - 20000, "kind": "ask", "question": "Canary: run the check", "options": [], "links": [], "commands": [{"label": "Echo canary", "command": "echo CMD-OK-8412", "cwd": "/tmp"}]},
])
write_ev("canary-decisions-stack", [
    {"id": "cst1", "at": now - 60000, "kind": "user", "by": "person", "text": "Prepare the decision stack."},
    {"id": "cst2", "at": now - 20000, "kind": "stack", "title": "Canary stack", "cards": [
        {"id": "pr-1", "rev": 1, "state": "open", "question": "Merge PR #1?", "explain": "Small docs fix.", "options": [{"label": "Merge", "reply": "MERGE-PR-1"}, {"label": "Hold", "reply": "HOLD-PR-1"}]},
        {"id": "pr-2", "rev": 1, "state": "open", "question": "Merge PR #2?", "explain": "Small test fix.", "options": [{"label": "Merge", "reply": "MERGE-PR-2"}, {"label": "Hold", "reply": "HOLD-PR-2"}]},
    ]},
])
write_ev("canary-done-next", [
    {"id": "cn1", "at": now - 60000, "kind": "user", "by": "person", "text": "Give me a next step."},
    {"id": "cn2", "at": now - 20000, "kind": "done", "summary": "next step test", "links": [], "nextSteps": [{"label": "Send the code", "kind": "here", "reply": "NEXT-STEP-5521"}]},
])
write_ev("canary-done-many", [
    {"id": "cdm1", "at": now - 60000, "kind": "user", "by": "person", "text": "Give me two next steps."},
    {"id": "cdm2", "at": now - 20000, "kind": "done", "summary": "two steps test", "links": [], "nextSteps": [{"label": "Write the notes", "kind": "here", "reply": "STEP-A-7310"}, {"label": "Tag the release", "kind": "here", "reply": "STEP-B-7311"}]},
])
write_ev("canary-done-plain", [
    {"id": "cdp1", "at": now - 60000, "kind": "user", "by": "person", "text": "Give me a next step."},
    {"id": "cdp2", "at": now - 20000, "kind": "done", "summary": "plain message test", "links": [], "nextSteps": [{"label": "Ship it", "kind": "here", "reply": "SHIP-6620"}]},
])
write_ev("canary-media-out", [
    {"id": "cmo1", "at": now - 60000, "kind": "user", "by": "person", "text": "Show the canary image."},
    {"id": "cmo2", "at": now - 20000, "kind": "done", "summary": "media ok", "media": [f"{up}/canary.png"], "links": [], "nextSteps": []},
])
write_ev("canary-handover", [
    {"id": "ch1", "at": now - 90000, "kind": "user", "by": "person", "text": "Remember ORCA-5150."},
    {"id": "ch2", "at": now - 70000, "kind": "done", "summary": "noted", "links": [], "nextSteps": []},
    {"id": "ch3", "at": now - 50000, "kind": "activity", "act": "provider", "text": "Model: Codex"},
    {"id": "ch4", "at": now - 30000, "kind": "user", "by": "person", "text": "Which code word did I ask you to remember?"},
    {"id": "ch5", "at": now - 10000, "kind": "done", "summary": "The code word is ORCA-5150.", "links": [], "nextSteps": []},
])
PY
# The welcome tour is done: a fresh data folder would open the app on its first step, over every page the shots go to.
echo "{\"marks\":{},\"finishedAt\":$NOW,\"finishedBy\":\"person\"}" > "$DATA/onboarding.json"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
# Only in the simulator's temporary server. Trigger a pending relink between shots, in the same process
# that serves the cached vault. The phone and computer keys are disposable and there are no vaults.
server_args=()
if [ "${SHOTS_ONLY:-}" = relink ]; then
  cat > "$DATA/relink.mjs" <<'JS'
import { createECDH } from 'node:crypto';
import { dirname, join } from 'node:path';
process.once('SIGUSR2', async () => {
  const { setPhoneKey, registerComputerKey } = await import(join(dirname(process.argv[1]), 'sitelogins.ts'));
  const key = () => createECDH('prime256v1').generateKeys('base64');
  setPhoneKey('', key());
  registerComputerKey('', { publicKey: key(), host: 'Sam’s laptop', bound: true });
});
JS
  server_args=(--import "$DATA/relink.mjs")
fi
env -u TASKDESK_SOCKET -u TASKDESK_ADMIN_SOCKET TASKDESK_MODE=server TASKDESK_BOTS=on TASKDESK_DATA="$DATA" TASKDESK_PORT=5290 TASKDESK_DRAIN_SECONDS=0 TASKDESK_MOBILE_PORT=$PORT \
  TASKDESK_MESH_CONTROL=https://mesh.example.com TASKDESK_MESH_NAME=td-shots \
  TASKDESK_ACCOUNT_USAGE=off TASKDESK_BROWSER_BIN="$CHROME" node ${server_args[@]+"${server_args[@]}"} "$ROOT/server/index.ts" > "$OUT/server.log" 2>&1 &
server_pid=$!
# Stop the test server when this run ends, also on a failure, and wait until its ports are free: the next run (the
# workflow's German shots) starts the same server on 5290. A SIGTERM alone returns at once while the server drains.
stop_server() {
  kill "$server_pid" 2>/dev/null || true
  for _ in $(seq 1 20); do kill -0 "$server_pid" 2>/dev/null || break; sleep 1; done
  kill -9 "$server_pid" 2>/dev/null || true
  wait "$server_pid" 2>/dev/null || true
  for _ in $(seq 1 30); do lsof -nP -iTCP:5290 -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 || break; sleep 1; done
}
trap stop_server EXIT
for _ in $(seq 1 60); do grep -q "Chrome .* up\|did not start" "$OUT/server.log" 2>/dev/null && break; sleep 1; done
cat "$OUT/server.log"
TOKEN="$(cat "$DATA/mobile-token")"
APP="$ROOT/ios/build/Build/Products/Debug-iphonesimulator/Dreamshift.app"
xcrun simctl install "$DEV" "$APP"
PAIR="taskdesk://pair?host=$IP&port=$PORT&token=$TOKEN"
LANG_ARGS=()
[[ "${SHOTS_ONLY:-}" = german || "${SHOTS_ONLY:-}" = approval-de ]] || LANG_ARGS=(-AppleLanguages "(en)" -AppleLocale en_US)
shot() { # name, wait seconds, launch args…
  local name="$1" wait="$2"; shift 2
  xcrun simctl terminate "$DEV" dev.taskdesk.mobile 2>/dev/null || true
  local list_args=()
  [ -z "${CHAT_LIST:-}" ] || list_args=(-chatListLazy "$CHAT_LIST")
  xcrun simctl launch "$DEV" dev.taskdesk.mobile ${LANG_ARGS[@]+"${LANG_ARGS[@]}"} ${list_args[@]+"${list_args[@]}"} -demoPair "$PAIR" "$@"
  [ -z "${BAR:-}" ] || xcrun simctl status_bar "$DEV" override --time "9:41" --dataNetwork wifi --wifiMode active --wifiBars 3 --cellularMode notSupported --batteryState discharging --batteryLevel 100 || true
  sleep "$wait"
  mkdir -p "$(dirname "$OUT/$name.png")"
  xcrun simctl io "$DEV" screenshot ${SHOTS_DISPLAY:+--display="$SHOTS_DISPLAY" --mask=black} "$OUT/$name.png"
}
# One launch before the first shot: the first launches on a fresh server and simulator come up without the person
# (Settings' profile card says "Add your name") or with an empty screen.
shot _warmup 15; rm -f "$OUT/_warmup.png"
if [ "${SHOTS_ONLY:-}" = chat-diff ]; then
  BAR=1
  for mode in 0 1; do
    label=$([ "$mode" = 1 ] && echo lazy || echo stack)
    CHAT_LIST="$mode" shot "$label/ask" 8 -demoOpen demo-ask
    CHAT_LIST="$mode" shot "$label/multi" 6 -demoOpen demo-multi
    CHAT_LIST="$mode" shot "$label/reply" 6 -demoOpen demo-reply
    CHAT_LIST="$mode" shot "$label/answered" 6 -demoOpen demo-answered
    CHAT_LIST="$mode" shot "$label/done" 6 -demoOpen demo-done
    CHAT_LIST="$mode" shot "$label/limit" 6 -demoOpen demo-limit
    CHAT_LIST="$mode" shot "$label/long" 6 -demoOpen demo-long
  done
  echo "### Chat screenshot diff (stack vs lazy)" | tee "$OUT/chat-diff.md"
  swift "$ROOT/scripts/ios-shot-diff.swift" "$OUT/stack" "$OUT/lazy" "$OUT/diff" | tee -a "$OUT/chat-diff.md"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then cat "$OUT/chat-diff.md" >> "$GITHUB_STEP_SUMMARY"; fi
  exit 0
fi
# SHOTS_ONLY=multi: the multi-select card before and after the first tick (its Send row must not move the options).
if [ "${SHOTS_ONLY:-}" = multi ]; then
  shot multi-none 10 -demoOpen demo-multi
  shot multi-one 10 -demoOpen demo-multi -demoPick 0
  exit 0
fi
if [ "${SHOTS_ONLY:-}" = relink ]; then
  shot relink-before 8 -demoSettings 1
  kill -USR2 "$server_pid"
  sleep 12
  xcrun simctl io "$DEV" screenshot "$OUT/relink-after.png"
  grep -q "Sam’s laptop" "$DATA/site-logins.json" || { echo "No pending link on the test server" >&2; exit 1; }
  if grep -q 'the phone sent pairing step' "$OUT/server.log"; then
    echo "Linking started without a tap" >&2
    exit 1
  fi
  exit 0
fi
# SHOTS_ONLY=serve: set up the demo server and the app, write $OUT/shot.sh (shot <name> <wait> <args…>) and keep the
# server running, so shots can be taken by hand between pose changes (the Duo's Closed/Open in the simulator's
# Device Hub). SHOTS_DISPLAY picks the screen (the Duo: primary = outer, primary-1 = inner).
if [ "${SHOTS_ONLY:-}" = serve ]; then
  cat > "$OUT/shot.sh" <<SH
#!/usr/bin/env bash
name="\$1" wait="\$2"; shift 2
xcrun simctl terminate "$DEV" dev.taskdesk.mobile 2>/dev/null || true
xcrun simctl launch "$DEV" dev.taskdesk.mobile -demoPair "$PAIR" "\$@"
sleep "\$wait"
xcrun simctl io "$DEV" screenshot \${SHOTS_DISPLAY:+--display="\$SHOTS_DISPLAY" --mask=black} "$OUT/\$name.png"
SH
  chmod +x "$OUT/shot.sh"
  echo "serving: $OUT/shot.sh"
  wait
fi
# The same flow as the app, from node: ticket with a page, WebSocket, the state and frames it sends.
node --input-type=module -e "
import { WebSocket } from 'ws';
const h = { authorization: 'Bearer $TOKEN', 'content-type': 'application/json' };
const r = await fetch('http://$IP:$PORT/api/browser/ticket', { method: 'POST', headers: h, body: JSON.stringify({ profile: 'default', url: 'https://example.com/' }) });
const { path } = await r.json();
const ws = new WebSocket('ws://$IP:$PORT' + path, { headers: h });
let n = 0;
ws.on('message', (d) => { const m = JSON.parse(d); if (m.t === 'frame' && ++n >= 2) { console.log('node client frames', n); process.exit(0); } else if (m.t === 'frame') {} else console.log('node client:', m.t, m.url ?? '', m.text ?? '', (m.tabs ?? []).map((t) => t.url).join(' ')); });
setTimeout(() => { console.log('node client frames', n); process.exit(0); }, 8000);
" || true
voice_shots() { # the voice reply (tap the mic to start, tap ■ to stop): idle mic, recording
  shot 16-voice-idle 8 -demoOpen demo-remind-done
  shot 20-voice-locked 8 -demoOpen demo-remind-done -demoVoice locked
}
voice_shots2() { # queued reply in the chat; the tap-to-record mic on the new task screen
  shot 22-queued-send-now 8 -demoOpen demo-queued
  shot 23-new-task-mic 8 -demoNew 1
  shot 25-new-task-locked 8 -demoNew 1 -demoNewVoice locked
}
chat_scenario_tests() {
  local result="$DATA/chat-scenarios.xcresult"
  rm -rf "$result" "$OUT/chat-scenarios"
  local code=0
  (cd "$ROOT/ios" && TEST_RUNNER_PAIR="$PAIR" TEST_RUNNER_API="http://$IP:$PORT" TEST_RUNNER_TOKEN="$TOKEN" \
    xcodebuild test-without-building -project Dreamshift.xcodeproj -scheme Dreamshift -destination "id=$DEV" \
    -derivedDataPath build -only-testing:DreamshiftUITests/ChatScenarioUITests -testLanguage en -testRegion US \
    -resultBundlePath "$result" -quiet) || code=$?
  xcrun xcresulttool export attachments --path "$result" --output-path "$OUT/chat-scenarios" 2>/dev/null || true
  if [ "$code" != 0 ]; then
    node "$ROOT/scripts/ios-test-failures.mjs" "$result" "iOS chat scenario UI tests" || true
  fi
  return "$code"
}
if [ "${SHOTS_ONLY:-}" = chat-scenarios ]; then
  chat_scenario_tests
  rc=$?
  kill %1 2>/dev/null || true; wait %1 2>/dev/null || true
  exit "$rc"
fi
# SHOTS_ONLY=outbox-live: OutboxLiveUITests against this server with a real outage. A small control server on
# 127.0.0.1:5299 freezes the Dreamshift server (SIGSTOP, its port still takes connections like a dead link) on /stop and
# lets it go on /cont; the test sends a reply during the outage, closes and opens the app, then checks the server has it
# exactly once after the reconnect. Screenshots and the timeline in $OUT/outbox-live.
if [ "${SHOTS_ONLY:-}" = outbox-live ]; then
  python3 -I - "$server_pid" <<'PY' &
import http.server, os, signal, sys
pid = int(sys.argv[1])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        sig = {'/stop': signal.SIGSTOP, '/cont': signal.SIGCONT}.get(self.path)
        if sig is None:
            self.send_response(404); self.end_headers(); return
        os.kill(pid, sig)
        print('outbox-live control:', self.path, flush=True)
        self.send_response(200); self.end_headers(); self.wfile.write(b'ok')
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', 5299), H).serve_forever()
PY
  ctl_pid=$!
  sleep 1
  result="$DATA/outbox-live.xcresult"
  rm -rf "$result" "$OUT/outbox-live"
  rc=0
  (cd "$ROOT/ios" && TEST_RUNNER_PAIR="$PAIR" TEST_RUNNER_API="http://$IP:$PORT" TEST_RUNNER_TOKEN="$TOKEN" TEST_RUNNER_CTRL="http://127.0.0.1:5299" \
    xcodebuild test-without-building -project Dreamshift.xcodeproj -scheme Dreamshift -destination "id=$DEV" \
    -derivedDataPath build -only-testing:DreamshiftUITests/OutboxLiveUITests -testLanguage en -testRegion US \
    -resultBundlePath "$result" -quiet) || rc=$?
  kill -CONT "$server_pid" 2>/dev/null || true
  kill "$ctl_pid" 2>/dev/null || true
  xcrun xcresulttool export attachments --path "$result" --output-path "$OUT/outbox-live" 2>/dev/null || true
  for f in "$OUT"/outbox-live/*.txt; do [ -f "$f" ] && { echo "== $f"; cat "$f"; }; done
  grep -n 'reply\|Idempotency\|outbox' "$OUT/server.log" | tail -40 || true
  [ "$rc" = 0 ] || node "$ROOT/scripts/ios-test-failures.mjs" "$result" "iOS outbox live test" || true
  kill %1 2>/dev/null || true; wait %1 2>/dev/null || true
  exit "$rc"
fi
if [ "${SHOTS_ONLY:-}" = gestures ]; then
  # The card's swipes with real touches (ios/DreamshiftUITests), recorded: $OUT/gestures.mp4. TASK picks the demo task.
  xcrun simctl io "$DEV" recordVideo --codec h264 --force "$OUT/gestures.mp4" &
  REC=$!
  sleep 1
  (cd "$ROOT/ios" && TEST_RUNNER_PAIR="$PAIR" TEST_RUNNER_TASK="${TASK:-demo-long}" xcodebuild test -project Dreamshift.xcodeproj \
    -scheme Dreamshift -destination "id=$DEV" -only-testing:DreamshiftUITests/CardGestureTests 2>&1 | grep -E "Test Case|error:|TEST (SUCCEEDED|FAILED)") || true
  kill -INT "$REC"; wait "$REC" 2>/dev/null || true
  kill %1 2>/dev/null || true
  exit 0
fi
steps_shots() { # the agent's step list above the reply box: one line, then open
  shot 49-steps-line 8 -demoOpen demo-now2 -stepsOpen 0
  shot 50-steps-open 8 -demoOpen demo-now2 -stepsOpen 1
}
if [ "${SHOTS_ONLY:-}" = steps ]; then steps_shots; kill %1 2>/dev/null || true; exit 0; fi
stream_shots() { # the agent's text while it writes (AgentText.swift): finished paragraphs as Markdown, the last one plain
  shot 51-streaming-text 8 -demoOpen demo-now2 -demoStreaming $'The redirect loses the **return path** when the session cookie expires: the login page reads it from the cookie, not from the query.\n\nI am changing the login route so it keeps `next` in the query and checks that it stays on this'
}
if [ "${SHOTS_ONLY:-}" = stream ]; then stream_shots; kill %1 2>/dev/null || true; exit 0; fi
if [ "${SHOTS_ONLY:-}" = voice ]; then voice_shots; voice_shots2; kill %1 2>/dev/null || true; exit 0; fi
outbox_shots() { # a reply that did not get through (MessageOutbox, Outbox.swift): "Not sent" with Retry and Edit
  shot 27-outbox-not-sent 8 -demoOpen demo-remind-done -demoOutbox 1
}
if [ "${SHOTS_ONLY:-}" = outbox ]; then outbox_shots; kill %1 2>/dev/null || true; exit 0; fi
if [ "${SHOTS_ONLY:-}" = side ]; then
  shot 26-side-chat 8 -demoOpen demo-side
  kill %1 2>/dev/null || true
  exit 0
fi
cards_shots() { # the cards (docs/cards.md): dock, Up next, the list's chips and Now line
  shot 30-dock-question 10 -demoOpen demo-dock
  shot 31-dock-option-note 10 -demoOpen demo-dock -demoDraft "but keep the backups in the US account"
  shot 32-dock-answer-field 10 -demoOpen demo-name
  shot 33-dock-done-todos 10 -demoOpen demo-tls
  shot 34-dock-done-steps 10 -demoOpen demo-tls
  shot 34b-topic-open 10 -demoOpen demo-tls -demoTopicOpen 1  # the whole topic after a tap on its one-line bar
  shot 35-dock-suggests 10 -demoOpen demo-suggest
  shot 38-up-next 8 -demoOpen demo-dock -demoUpNext 1
  shot 39-list-needs-you 8
  shot 40-list-working-now 8 -demoSection working
  shot 40b-list-tiles 8 -demoScrollTiles 1  # Later · Scheduled · Archived at the end of Chats
  steps_shots
  stream_shots
  shot 41-list-todos 8 -demoSection todos
  shot 48-list-workflows 8 -demoSection workflows  # a workflow whose agent works shows under Working (40), not here
  shot 42-card-in-chat 10 -demoOpen demo-tls
  shot 43-card-line 10 -demoOpen demo-long -demoScrollTop 1
  shot 47-reply-four-lines 10 -demoOpen demo-tls -demoDraft "Renew staging too, but first check that the monitoring knows the new fingerprint. Then tell me which hosts still use the old chain, and whether the cron job for the renewals can run on the same box as the backups."
}
approval_shots() { # the approval popup (ApprovalPrompt.swift), one per kind, demo data from -demoApproval
  shot 70-approval-login 8 -demoApproval login
  shot 71-approval-card 8 -demoApproval card
  shot 72-approval-mac 8 -demoApproval mac
  shot 73-approval-sms 8 -demoApproval sms
  shot 74-approval-connector 8 -demoApproval connector
  shot 74-approval-working 8 -demoApproval working
  shot 74-approval-denying 8 -demoApproval denying
  shot 74-approval-used 8 -demoApproval login-used
  shot 74-approval-error 8 -demoApproval login-error
  shot 74-approval-chat 8 -demoApproval chat -demoOpen demo-workflow-idle
}
if [[ "${SHOTS_ONLY:-}" = approval || "${SHOTS_ONLY:-}" = approval-de ]]; then
  approval_shots
  xcrun simctl ui "$DEV" appearance dark
  shot 75-dark-approval-card 8 -demoApproval card
  kill %1 2>/dev/null || true
  exit 0
fi
if [ "${SHOTS_ONLY:-}" = limit ]; then
  shot 44-limit-row 8 -demoOpen demo-limit
  shot 45-login-row 8 -demoOpen demo-login
  kill %1 2>/dev/null || true
  exit 0
fi
dark_shots() { # the main screens in dark mode (contrast: nothing light on light)
  xcrun simctl ui "$DEV" appearance dark
  shot 60-dark-task-list 8
  shot 61-dark-ask-card 10 -demoOpen demo-ask
  shot 62-dark-done-card 10 -demoOpen demo-done -demoPick 0,2
  shot 63-dark-answered 10 -demoOpen demo-answered
  shot 65-dark-settings 8 -demoSettings 1
  shot 66-dark-new-task 8 -demoNew 1
  xcrun simctl ui "$DEV" appearance light
}
# SHOTS_ONLY=share: "Share to…" after a share from another app, and the chat of the picked task with it in the reply box.
share_shots() {
  local icon="$ROOT/ios/Dreamshift/Assets.xcassets/AppIcon.appiconset/icon.png"
  shot 80-share-picker 8 -demoShare "https://example.com/invoice-march" -demoShareFile "$icon"
  shot 81-share-into-task 10 -demoShare "https://example.com/invoice-march" -demoShareFile "$icon" -demoShareInto demo-remind-done
}
if [ "${SHOTS_ONLY:-}" = share ]; then share_shots; kill %1 2>/dev/null || true; exit 0; fi
if [ "${SHOTS_ONLY:-}" = dark ]; then dark_shots; kill %1 2>/dev/null || true; exit 0; fi
# SHOTS_ONLY=bugreport: the bug report sheet in light and dark mode (its primary button: dark text on the light ink fill in dark mode).
if [ "${SHOTS_ONLY:-}" = bugreport ]; then
  xcrun simctl ui "$DEV" appearance light
  shot 80-bug-report 12 -demoOpen demo-done -demoBugReport 1
  xcrun simctl ui "$DEV" appearance dark
  shot 81-dark-bug-report 12 -demoOpen demo-done -demoBugReport 1
  kill %1 2>/dev/null || true; exit 0
fi
# SHOTS_ONLY=bots: the Chats tab's tiles and the Scheduled page, the Bots tab's tree and a Bot's stat tiles.
bot_shots() {
  shot 78-chats-tiles 10 -demoScrollTiles 1
  shot 79-chats-scheduled-page 8 -demoSection workflows
  shot 80-bots-tab 10 -demoTab bots
  shot 80b-bots-tab-tree 12 -demoInApp 1 -demoTeam 1 -demoTab bots
  shot 81-bot-tiles 10 -demoOpen demo-bot
  shot 82-bot-sheet 12 -demoOpen demo-bot -demoBotSheet 1
}
# On the in-app demo as a shared server (Demo.swift `-demoTeam`): Bot settings of the person's own Bot (company, team in
# the org, people, who it asks, owner), a teammate's Bot offered to the person (the takeover card in its chat) and that
# Bot's settings with Take it over / No.
bot_team_shots() {
  shot 83-bot-settings-team 12 -demoInApp 1 -demoTeam 1 -demoOpen b1 -demoBotSheet 1
  shot 84-bot-takeover-card 10 -demoInApp 1 -demoTeam 1 -demoOpen b2
  shot 85-bot-takeover-settings 12 -demoInApp 1 -demoTeam 1 -demoOpen b2 -demoBotSheet 1
}
if [ "${SHOTS_ONLY:-}" = bots ]; then bot_shots; bot_team_shots; kill %1 2>/dev/null || true; exit 0; fi
# SHOTS_ONLY=addbutton: New task / New to-do, top right in the Chats and To-dos bars.
# SHOTS_ONLY=updating: the list's note while the server updates itself (RestartNotice), and the old-list note beside it.
if [ "${SHOTS_ONLY:-}" = updating ]; then
  shot 4h-task-list-updating 8 -demoRestart 1
  shot 4f-task-list-stale 8 -demoStaleList 1
  shot 4j-task-list-syncing 8 -demoSyncing 1
  kill %1 2>/dev/null || true; exit 0
fi
if [ "${SHOTS_ONLY:-}" = addbutton ]; then
  shot 90-add-bar-tasks 8
  shot 91-add-bar-todos 8 -demoSection todos
  kill %1 2>/dev/null || true; exit 0
fi
# SHOTS_ONLY=projects: the list in the person's projects (Projects.swift) and a project's page (ProjectView.swift), on the
# in-app demo with its projects (-demoProjects).
projects_shots() {
  shot 90-projects-list 10 -demoInApp 1 -demoProjects 1
  shot 91-project-page 12 -demoInApp 1 -demoProjects 1 -demoProject p1
}
if [ "${SHOTS_ONLY:-}" = projects ]; then projects_shots; kill %1 2>/dev/null || true; exit 0; fi
if [ "${SHOTS_ONLY:-}" = store ]; then
  # Apple's 9:41 and a full status bar; set again before every shot (a relaunch can drop it), the time as plain text
  # (an ISO date was ignored: the shots showed the runner's clock).
  BAR=1
  shot store-00-warmup 20 -demoInApp 1  # the first start after the install is slow; this one is not used
  shot store-03-list 8 -demoInApp 1  # before the demo's two working tasks finish (Demo.swift workUntil, 20 s)
  shot store-01-ask 12 -demoInApp 1 -demoOpen t1
  shot store-02-pay 10 -demoInApp 1 -demoApproval store-card
  shot store-04-done 10 -demoInApp 1 -demoOpen t2
  shot store-05-multi 10 -demoInApp 1 -demoOpen t3
  shot store-06-working 10 -demoInApp 1 -demoOpen t4
  shot store-07-live 12 -demoInApp 1 -demoBrowser "https://stats.example.com"
  shot store-08-bots 12 -demoInApp 1 -demoTeam 1 -demoTab bots
  shot store-09-bot 12 -demoInApp 1 -demoTeam 1 -demoOpen b1
  shot store-10-todos 10 -demoInApp 1 -demoSection todos
  shot store-11-login 10 -demoInApp 1 -demoApproval login
  xcrun simctl ui "$DEV" appearance dark
  shot store-21-dark-ask 10 -demoInApp 1 -demoOpen t1
  shot store-22-dark-list 10 -demoInApp 1
  shot store-23-dark-pay 10 -demoInApp 1 -demoApproval store-card
  xcrun simctl ui "$DEV" appearance light
  kill %1 2>/dev/null || true; exit 0
fi
if [ "${SHOTS_ONLY:-}" = german ]; then
  shot de-1-list 10
  shot de-2-ask-card 10 -demoOpen demo-ask
  shot de-3-done-card 10 -demoOpen demo-tls
  shot de-4-todos 8 -demoSection todos
  shot de-5-settings 8 -demoSettings 1
  shot de-6-behavior 8 -demoSettings 1 -demoBehavior 1
  shot de-7-bot-tiles 10 -demoOpen demo-bot
  shot de-8-preview-new 10 -demoOpen demo-preview -previewSeenSince 0
  kill %1 2>/dev/null || true; exit 0
fi
# SHOTS_ONLY=settings: the Settings tab, Sessions, Profile, and the Settings tab in dark mode.
if [ "${SHOTS_ONLY:-}" = settings ]; then
  shot 4b-settings 8 -demoSettings 1
  shot 4c-settings-behavior 8 -demoSettings 1 -demoBehavior 1 -linksInApp 1
  shot 4e-settings-notifications 8 -demoSettings 1 -demoNotifications 1
  xcrun simctl ui "$DEV" appearance dark
  shot 65-dark-settings 8 -demoSettings 1
  xcrun simctl ui "$DEV" appearance light
  kill %1 2>/dev/null || true; exit 0
fi
# SHOTS_ONLY=environments: Settings › Environments as a map (the demo places: this server, a linked computer, an SSH machine, an offline one).
if [ "${SHOTS_ONLY:-}" = environments ]; then
  shot 93-environments-map 10 -demoSettings 1 -demoEnvironments 1
  shot 93-environments-join-code 10 -demoSettings 1 -demoEnvironments 1 -demoJoinCode 1
  kill %1 2>/dev/null || true; exit 0
fi
if [ "${SHOTS_ONLY:-}" = workingchip ]; then
  shot 50-chips-needs-you 8
  shot 51-chips-working 8 -demoSection working
  shot 52-settings-working-chip 8 -demoSettings 1 -demoBehavior 1
  kill %1 2>/dev/null || true; exit 0
fi
if [ "${SHOTS_ONLY:-}" = preview ]; then
  shot 80-preview-chat 10 -demoOpen demo-preview
  shot 81-preview-list 10 -demoOpen demo-preview -demoPreviews 1
  shot 82-preview-page 12 -demoOpen demo-preview -demoPreviews 1 -demoPreviewPage 0
  shot 83-preview-computer 10 -demoOpen demo-preview -demoPreviews 1 -demoPreviewPage 2
  shot 84-preview-new 10 -demoOpen demo-preview -previewSeenSince 0
  kill %1 2>/dev/null || true; exit 0
fi
if [ "${SHOTS_ONLY:-}" = imagerefs ]; then shot 40-image-refs 10 -demoOpen demo-imgref; kill %1 2>/dev/null || true; exit 0; fi
issue_shots() { # the Issues tab (Issues.swift), on the in-app demo (Demo.swift)
  shot 80-issues-who 10 -demoInApp 1 -demoTab issues -todoStyle advanced -issueGrouping who -issueGroupFilter all
  shot 81-issues-team 10 -demoInApp 1 -demoTeam 1 -demoTab issues -todoStyle advanced -issueGrouping who -issueWho all -issueGroupFilter all
  shot 82-issues-status 10 -demoInApp 1 -demoTab issues -todoStyle advanced -issueGrouping status -issueGroupFilter all
  shot 83-issue-page 10 -demoInApp 1 -demoTab issues -todoStyle advanced -issueGrouping who -demoIssue CO-11
}
if [ "${SHOTS_ONLY:-}" = issues ]; then issue_shots; kill %1 2>/dev/null || true; exit 0; fi
# SHOTS_ONLY=quote: a sent reply with its quote, and a quote above the reply box.
quote_shots() { shot 41-reply-quote 10 -demoOpen demo-quote -demoQuote q4; }
if [ "${SHOTS_ONLY:-}" = quote ]; then quote_shots; kill %1 2>/dev/null || true; exit 0; fi
if [ "${SHOTS_ONLY:-}" = cards ]; then cards_shots; kill %1 2>/dev/null || true; exit 0; fi
# One launch with staggered responses so every shot follows the same provider load.
if [ "${SHOTS_ONLY:-}" = provider-progress ]; then
  # Simulator launch time varies. Sample through startup and both replies instead of
  # assuming the view has appeared a fixed number of seconds after simctl launch.
  shot 84-providers-00 2 -demoSettings 1 -demoAccounts progress
  for frame in {01..16}; do
    sleep 2
    xcrun simctl io "$DEV" screenshot "$OUT/84-providers-$frame.png"
  done
  kill %1 2>/dev/null || true
  exit 0
fi
model_shots() { # the model picker (ModelPicker.swift): ♥, then the Claude tab
  for kind in codex antigravity acp; do
    shot "84-accounts-$kind" 10 -demoSettings 1 -demoAccounts "$kind"
  done
  shot 85-model-picker 16 -demoOpen demo-ask -demoModels 1 -demoModelTab fav
  shot 86-model-picker-claude 16 -demoOpen demo-ask -demoModels 1 -demoModelTab claude
  # New task (NewTaskView.swift): the Model row with a model and its options, then its picker.
  shot 87-new-task-model 8 -demoNew 1 -demoNewModel claude/opus
  shot 88-new-task-model-picker 12 -demoNew 1 -demoNewModel claude/opus -demoNewModels 1 -demoModelTab claude
}
if [ "${SHOTS_ONLY:-}" = models ]; then model_shots; kill %1 2>/dev/null || true; exit 0; fi
# SHOTS_ONLY=connect: Settings › Connectors with Connect a service (the in-app demo's catalog).
if [ "${SHOTS_ONLY:-}" = connect ]; then
  shot 91-connect-service 12 -demoApp 1 -demoLogins 1
  # The catalog (ConnectorCatalogView.swift): search, filter chips and results; its outside sources behind
  # Show N more; an entry's sheet with the key form (from the publisher), and one from an outside source.
  shot 91b-connect-catalog 14 -demoApp 1 -demoLogins 1 -demoCatalog 1
  shot 91c-connect-search 14 -demoApp 1 -demoLogins 1 -demoCatalogSearch e
  shot 91d-connect-detail 14 -demoApp 1 -demoLogins 1 -demoCatalogEntry com.example.maps/maps
  shot 91e-connect-detail-registry 14 -demoApp 1 -demoLogins 1 -demoCatalogSearch notes -demoCatalogEntry io.github.someone/notes
  shot 91f-connect-team-form 14 -demoApp 1 -demoLogins 1 -demoCatalogEntry crm
  # A Dreamshift for one person: the catalog under the per-person line; Connect answers the kit's sign-in command.
  shot 91g-connect-single-user 14 -demoApp 1 -demoLogins 1 -demoSingleUser 1 -demoConnect notion
  # Stop the server and wait until it is gone: the German shots start their own on the same port right after.
  kill "$server_pid" 2>/dev/null || true
  for _ in $(seq 1 30); do kill -0 "$server_pid" 2>/dev/null || break; sleep 1; done
  kill -9 "$server_pid" 2>/dev/null || true
  exit 0
fi
# SHOTS_ONLY=pwguide: Settings › Passwords and keys › Connect a password manager, each manager's sheet with its Step by step
# closed and open (ConnectGuideSection; the in-app demo's guides from web/demo.json), scrolled with -demoPwAnchor; then the
# open guides in German (-taskdesk-lang de last: the app keeps the language it was given).
if [ "${SHOTS_ONLY:-}" = pwguide ]; then
  for lang in en de; do
    lang_arg=()
    [ "$lang" = en ] || lang_arg=(-taskdesk-lang "$lang")
    for m in onepassword bitwarden keepassxc; do
      if [ "$lang" = en ]; then
        shot "pwguide/$lang-$m-closed" 14 ${lang_arg[@]+"${lang_arg[@]}"} -demoApp 1 -demoSettings 1 -demoPage passwords -demoPwConnect "$m" -demoPwAnchor bottom
      fi
      shot "pwguide/$lang-$m-open-center" 14 ${lang_arg[@]+"${lang_arg[@]}"} -demoApp 1 -demoSettings 1 -demoPage passwords -demoPwConnect "$m" -demoPwGuide 1 -demoPwAnchor center
      shot "pwguide/$lang-$m-open-bottom" 14 ${lang_arg[@]+"${lang_arg[@]}"} -demoApp 1 -demoSettings 1 -demoPage passwords -demoPwConnect "$m" -demoPwGuide 1 -demoPwAnchor bottom
    done
  done
  kill %1 2>/dev/null || true
  exit 0
fi
# SHOTS_ONLY=lists: Settings lists with icon columns (in-app demo).
if [ "${SHOTS_ONLY:-}" = lists ]; then
  lists_rendered() {
    (cd "$ROOT" && node --input-type=module - "$1" <<'JS'
import { readFileSync } from 'node:fs';
import { decodePng } from './scripts/pngdiff.mjs';
const { width, height, data } = decodePng(readFileSync(process.argv[2]));
let ink = 0;
for (let i = width * Math.floor(height * 0.15); i < width * Math.floor(height * 0.9); i++) {
  if (data[i * 4] < 128) ink++;
}
process.exitCode = ink < width * height * 0.001 ? 1 : 0;
JS
    )
  }
  lists_shot() {
    local file="$OUT/$1.png"
    shot "$@"
    for _ in 1 2 3 4; do
      lists_rendered "$file" && return 0
      sleep 5
      xcrun simctl io "$DEV" screenshot "$file"
    done
    lists_rendered "$file" || { echo "Blank lists screenshot: $file" >&2; return 1; }
  }
  lists_shot lists-connectors 12 -demoApp 1 -demoSettings 1 -demoPage logins
  lists_shot lists-keys 12 -demoApp 1 -demoSettings 1 -demoPage keys
  lists_shot lists-computer 12 -demoApp 1 -demoSettings 1 -demoPage computer
  lists_shot lists-passwords 12 -demoApp 1 -demoSettings 1 -demoPage passwords
  lists_shot lists-environments 12 -demoApp 1 -demoSettings 1 -demoEnvironments 1
  kill %1 2>/dev/null || true
  exit 0
fi
if [ "${SHOTS_ONLY:-}" = remind ]; then
  # A busy simulator sometimes shows only the status bar at capture time. Check for ink
  # below it and retry the capture without restarting the app.
  rendered() {
    (cd "$ROOT" && node --input-type=module - "$1" <<'JS'
import { readFileSync } from 'node:fs';
import { decodePng } from './scripts/pngdiff.mjs';
const { width, height, data } = decodePng(readFileSync(process.argv[2]));
let ink = 0;
for (let i = width * Math.floor(height * 0.15); i < width * Math.floor(height * 0.9); i++) {
  if (data[i * 4] < 128) ink++;
}
process.exitCode = ink < width * height * 0.001 ? 1 : 0;
JS
    )
  }
  reminder_shot() {
    local file="$OUT/$1.png"
    shot "$@"
    for _ in 1 2 3 4; do
      rendered "$file" && return 0
      sleep 5
      xcrun simctl io "$DEV" screenshot "$file"
    done
    rendered "$file" || { echo "Blank reminder screenshot: $file" >&2; return 1; }
  }
  reminder_shot 13-remind-done 10 -demoOpen demo-remind-done
  reminder_shot 14-remind-ask 10 -demoOpen demo-remind-ask
  reminder_shot 15-remind-only 10 -demoOpen demo-remind-only
  # The iPad's split view can give a card less space than a phone. Check both using the same server.
  if [ -z "${SHOTS_DEVICE:-}" ]; then
    DEV="$(xcrun simctl list devices available -j | python3 -c 'import json,sys; print(next(x["udid"] for k,v in json.load(sys.stdin)["devices"].items() if "iOS" in k for x in v if x["name"].startswith("iPad")))')"
    xcrun simctl bootstatus "$DEV" -b
    xcrun simctl install "$DEV" "$APP"
    shot _ipad_warmup 15; rm -f "$OUT/_ipad_warmup.png"
    reminder_shot 16-remind-ipad 15 -demoOpen demo-remind-only
    xcrun simctl shutdown "$DEV"
  fi
  kill %1 2>/dev/null || true
  exit 0
fi
# SHOTS_SET=checked (the iOS workflow on a PR without the label ios-shots): only the shots whose result is checked
# below (picks and a typed answer sent) plus the first card; all others only with the
# full set (master, the label, a run by hand).
full() { [ "${SHOTS_SET:-all}" != checked ]; }
shot 1-ask-card 10 -demoOpen demo-ask
# Settings › Connectors with Connect a service (the built-in demo's catalog).
shot 91-connect-service 12 -demoApp 1 -demoLogins 1
if full; then shot 70-approval-card 10 -demoOpen demo-approval; fi
if full; then shot 48-answered-cards 10 -demoOpen demo-answered; fi
if full; then shot 49-reply-archive 10 -demoOpen demo-reply; fi
if full; then shot 2-live-view 16 -demoBrowser https://example.com/; fi
if full; then shot 4-task-list 8; fi
# A page the agent opened that was not opened here yet: the Preview button with its dot and the "Open preview" row (#1413).
if full; then shot 84-preview-new 10 -demoOpen demo-preview -previewSeenSince 0; fi
# Settings › Environments as a map (the server, this app and the other machines, lines for in use, standby and offline).
shot 93-environments-map 10 -demoSettings 1 -demoEnvironments 1
# The list while the app cannot reach Dreamshift yet: the note says from when the list on screen is.
shot 4f-task-list-stale 8 -demoStaleList 1
# The server updates itself (it said so on the push stream before it stopped): the calm note instead of "Offline".
shot 4h-task-list-updating 8 -demoRestart 1
# A slow update of a recent list: the small sync mark at the end of the search field (ListStatus `sync`).
shot 4j-task-list-syncing 8 -demoSyncing 1
# Opening on an old list: shadow rows in its place until the new list is in.
shot 4g-task-list-shadow 8 -demoShadow 1
if full; then voice_shots; fi
if full; then voice_shots2; fi
if full; then outbox_shots; fi
if full; then shot 4b-settings 8 -demoSettings 1; fi
if full; then shot 4c-settings-behavior 8 -demoSettings 1 -demoBehavior 1 -linksInApp 1; fi
if full; then shot 4e-settings-notifications 8 -demoSettings 1 -demoNotifications 1; fi
if full; then shot 4d-in-app-link 14 -demoOpen demo-done -demoInAppLink https://example.com/; fi
# Several at once (a `multi` card, and the done card's steps): boxes ticked (the first and the third), then the app
# sends them together itself and the server must have got one combined reply and the indices of both next steps.
if full; then shot 5-multi-ask 10 -demoOpen demo-multi -demoPick 0,2; fi
if full; then shot 6-multi-done 10 -demoOpen demo-done -demoPick 0,2; fi
ev() { curl -sf -H "authorization: Bearer $TOKEN" "http://$IP:$PORT/api/tasks/$1/events"; }
# The app sends a while after the card shows; on a slow runner that can be after the shot, and the next launch ends
# the app. So before it goes on, wait (at most 60 s) until the server has the person's new message; the checks below
# then say what is wrong when it never came.
sent_wait() { # task, number of the person's messages before the send
  for _ in $(seq 1 60); do
    ev "$1" | node -e 'const ev = JSON.parse(require("fs").readFileSync(0, "utf8")); process.exit(ev.filter((e) => e.kind === "user").length > Number(process.argv[1]) ? 0 : 1)' "$2" 2>/dev/null && return 0
    sleep 1
  done
}
shot 7-multi-ask-sent 12 -demoOpen demo-multi -demoPick 0,2 -demoSendPicks 1
sent_wait demo-multi 1
shot 8-multi-done-sent 12 -demoOpen demo-done -demoPick 0,2 -demoSendPicks 1
sent_wait demo-done 2
ev demo-multi | node -e '
const ev = JSON.parse(require("fs").readFileSync(0, "utf8"));
const want = "I pick several of the options:\n- Post it on the blog\n- Post the short version on social";
if (!ev.some((e) => e.kind === "user" && e.text === want)) { console.error("multi ask: no combined reply", JSON.stringify(ev.filter((e) => e.kind === "user"))); process.exit(1); }
if (!ev.find((e) => e.id === "m2")?.answered) { console.error("multi ask: card not answered"); process.exit(1); }
console.log("multi ask: one combined reply, card answered");'
ev demo-done | node -e '
const ev = JSON.parse(require("fs").readFileSync(0, "utf8"));
const d = ev.find((e) => e.id === "d4");
if (JSON.stringify(d?.chosenMany) !== "[0,2]") { console.error("multi done: chosenMany", JSON.stringify(d)); process.exit(1); }
if (!ev.some((e) => e.kind === "user" && /Tidy the test data[\s\S]*Run the checks again/.test(e.text ?? ""))) { console.error("multi done: no numbered message"); process.exit(1); }
console.log("multi done: chosenMany [0,2], one numbered message");'
if full; then shot 9-multi-done-after 8 -demoOpen demo-done; fi
# An open question: the reply box is its field (its placeholder), then typed and sent as the reply to that card.
if full; then shot 10-text-ask 10 -demoOpen demo-text; fi
if full; then shot 11-text-ask-typed 10 -demoOpen demo-text -demoDraft "Acme Support"; fi
if full; then shot 13-remind-done 10 -demoOpen demo-remind-done; fi
if full; then shot 14-remind-ask 10 -demoOpen demo-remind-ask; fi
if full; then shot 16-done-behind 10 -demoOpen demo-done-behind; fi
if full; then shot 18-done-behind-todo 10 -demoOpen demo-done-todo; fi
if full; then shot 26-side-chat 8 -demoOpen demo-side; fi
if full; then cards_shots; fi
if full; then model_shots; fi
if full; then approval_shots; fi
if full; then dark_shots; fi
if full; then bot_shots; fi
if full; then share_shots; fi
shot 12-text-ask-sent 12 -demoOpen demo-text -demoDraft "Acme Support" -demoSend 1
ev demo-text | node -e '
const ev = JSON.parse(require("fs").readFileSync(0, "utf8"));
if (!ev.some((e) => e.kind === "user" && e.text === "Acme Support")) { console.error("text ask: no reply", JSON.stringify(ev.filter((e) => e.kind === "user"))); process.exit(1); }
if (!ev.find((e) => e.id === "t3")?.answered) { console.error("text ask: card not answered"); process.exit(1); }
console.log("text ask: reply sent, card answered");'
chat_scenario_tests
# Last: these switch the app to its in-app demo.
if full; then issue_shots; fi
if full; then bot_team_shots; fi
# End the server, so a second run (SHOTS_ONLY=german in the iOS workflow) gets its port.
kill %1 2>/dev/null || true; wait %1 2>/dev/null || true
cat "$OUT/server.log"
