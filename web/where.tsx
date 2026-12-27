// The desktop app's own page for the setup wizard's server phase (web/ServerWizard.tsx, the flow in web/setupflow.ts):
// the Windows app's first screen while it has no server (it has no Dreamshift service of its own), and the wizard
// File › Set Up a New Server… and the setup agent open (main.cjs openWizard). The app
// ships this page in resources/web (scripts/build-desktop.mjs) and loads it from taskdesk-app://local/where.html, or the
// server's /where.html without its own copy. The query says where to start: `at` = host (the hosting companies),
// progress (a setup being watched) or create (a rent under way); `provider` and `size` preset the rent; `cancel=1`
// shows Back on the first screen, which returns to the server the app was on (leaveSetup). Connecting leaves this
// page: the app opens the server, whose own page goes on at P1 with the server phase ticked.
import './desktopbridge.ts';
import { useCallback, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/geist/400.css';
import '@fontsource/geist/500.css';
import '@fontsource/geist/600.css';
import '@fontsource/geist-mono/400.css';
import '@fontsource/geist-mono/500.css';
import './tailwind.css';
import './tokens.css';
import './styles.css';
import './featurestyles.ts';
import { localizeKeys } from './keys.ts';
import { startTooltips } from './tooltip.ts';
import { guardComposing } from './typing.ts';
import { ServerWizard } from './ServerWizard.tsx';
import { SetupFrame } from './SetupShell.tsx';
import { setupApp } from './setupapp.ts';
import { back, begin, forward, jump, phaseStates, retrace, type Answers, type Ctx, type Flow, type ScreenId } from './setupflow.ts';

// Before any key handler, as in web/main.tsx: a key the input method is composing with is its own (typing.ts).
guardComposing(window);
document.documentElement.classList.add('electron');
// The Mac app draws its window buttons over the page (room for them: --mac-buttons, as in web/main.tsx).
if (navigator.userAgent.includes('Macintosh')) document.documentElement.classList.add('mac-app');
localizeKeys(document.body);
for (const type of ['dragover', 'drop'] as const) window.addEventListener(type, (e) => e.preventDefault());

const CTX: Ctx = { app: true, onServer: false, computer: false, mac: false, bring: false, keys: true };

/** Where the wizard starts from the page's query (where.html?at=…): 'create' is the rent under way, shown on S5. */
function startOf(q: URLSearchParams): { flow: Flow; cancel: boolean; preset: { provider?: string; size?: string } } {
  const at = q.get('at');
  const cancel = q.get('cancel') === '1';
  // Only these three come from the app; anything else starts on the first screen.
  const screen: ScreenId | null = at === 'create' || at === 'progress' ? 'progress' : at === 'host' ? 'host' : null;
  // Opened at the hosting companies without a way back to the app: Back goes to S1.
  const seed: ScreenId[] = screen === 'host' && !cancel ? ['where'] : [];
  const answers: Answers = screen === 'host' || screen === 'progress' ? { where: 'rent' } : {};
  const preset = { ...(q.get('provider') ? { provider: q.get('provider')! } : {}), ...(q.get('size') ? { size: q.get('size')! } : {}) };
  if (preset.provider) answers.host = preset.provider;
  return { flow: begin(CTX, screen, answers, seed), cancel, preset };
}

function Where() {
  const start = useMemo(() => startOf(new URLSearchParams(location.search)), []);
  const [flow, setFlow] = useState<Flow>(start.flow);
  const app = setupApp();
  const leave = start.cancel && app?.leaveSetup ? () => void app.leaveSetup?.() : undefined;
  const go = useCallback((patch?: Answers) => setFlow((f) => forward(f, CTX, patch).flow), []);
  const to = useCallback((s: ScreenId, commit: boolean | 'retrace' = false) => setFlow((f) => (commit === 'retrace' ? retrace(f, CTX, s) : jump(f, s, { commit }))), []);
  return (
    <SetupFrame phases={phaseStates(flow, CTX)} later={leave && flow.at !== 'where' ? { onClick: leave } : undefined}>
      <ServerWizard flow={flow} ctx={CTX} go={go} jump={to} back={() => setFlow(back)} leave={leave} preset={start.preset} />
    </SetupFrame>
  );
}

startTooltips();
createRoot(document.getElementById('root')!).render(<Where />);
