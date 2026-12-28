// The welcome tour's coach (web/demo.html?practice=1): a card over the real app in demo mode that names one key at a
// time, and the short "All set!" at the end. It only reads: the demo's tasks (web/demomode.ts), the task open in the
// app (OPEN_TASK_EVENT) and whether a field has the focus. The app itself does every step, so the practice is always
// the interface people get. Rules: web/practice.ts. The tour around it (web/Practice.tsx) hears the end by message.
import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { Button, Kbd } from './ui/parts.tsx';
import { celebrate } from './StarPrompt.tsx';
import { MascotFace } from './Logo.tsx';
import { useT } from './i18n.ts';
import { demoTasks, onDemoChange } from './demomode.ts';
import { OPEN_TASK_EVENT, PRACTICE_BOT_ID, PRACTICE_NAV_EVENT, type PracticeTarget } from './demolink.ts';
import { coachFor, coachSpot, PRACTICE_MESSAGE, STEPS, type PracticeEnd } from './practice.ts';
import demoData from './demo.json' with { type: 'json' };
import { isTyping } from './typing.ts';

type Stage = 'chats' | 'bots' | 'todos' | 'shortcuts';

function showTarget(detail: PracticeTarget) {
  window.dispatchEvent(new CustomEvent<PracticeTarget>(PRACTICE_NAV_EVENT, { detail }));
}

/** Tells the tour around the page; alone (no tour) the demo just goes on. */
function tell(end: PracticeEnd) {
  if (window.parent !== window) window.parent.postMessage({ type: PRACTICE_MESSAGE, end }, location.origin);
}

const typingNow = () => isTyping();

/** The coach card steps aside while a dialog of the demo is open (Remind me at 1024x768 sat under it): its place from
 *  `coachSpot`, looked at again whenever the page changes or the window resizes. */
function useStepAside(): [RefObject<HTMLElement | null>, CSSProperties | undefined] {
  const ref = useRef<HTMLElement | null>(null);
  const [spot, setSpot] = useState<{ left: number; top: number; width: number } | null>(null);
  useEffect(() => {
    let frame = 0;
    const look = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const el = ref.current;
        // design-lint: allow reads the demo's open dialog to step aside, renders none
        const dlg = [...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')].find((d) => !el?.contains(d) && d.getClientRects().length > 0);
        const r = dlg?.getBoundingClientRect();
        const next = el ? coachSpot({ width: el.offsetWidth, height: el.offsetHeight }, r ? { left: r.left, top: r.top, width: r.width, height: r.height } : null, window.innerWidth, window.innerHeight) : null;
        setSpot((was) => (JSON.stringify(was) === JSON.stringify(next) ? was : next));
      });
    };
    const mo = new MutationObserver(look);
    mo.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', look);
    look();
    return () => {
      cancelAnimationFrame(frame);
      mo.disconnect();
      window.removeEventListener('resize', look);
    };
  }, []);
  return [ref, spot ? { left: spot.left, top: spot.top, width: spot.width, right: 'auto', bottom: 'auto' } : undefined];
}

function Coach() {
  const tr = useT();
  const [stage, setStage] = useState<Stage>('chats');
  const [, bump] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [typing, setTyping] = useState(false);
  const zeroAt = useRef<HTMLDivElement>(null);
  const [aside, asideStyle] = useStepAside();

  useEffect(() => {
    const again = () => bump((n) => n + 1);
    const off = onDemoChange(again);
    const onOpen = (e: Event) => setOpen((e as CustomEvent<string | null>).detail);
    const onFocus = () => setTimeout(() => setTyping(typingNow()), 0);
    window.addEventListener(OPEN_TASK_EVENT, onOpen);
    document.addEventListener('focusin', onFocus);
    document.addEventListener('focusout', onFocus);
    // Working tasks come back by themselves and reminders run out: look again now and then.
    const tick = setInterval(again, 1000);
    return () => {
      off();
      window.removeEventListener(OPEN_TASK_EVENT, onOpen);
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', onFocus);
      clearInterval(tick);
    };
  }, []);

  const c = coachFor(demoTasks(), open, typing, Date.now());
  const complete = stage === 'shortcuts' && c.zero;
  const show = (next: Stage) => {
    setStage(next);
    if (next === 'bots') {
      showTarget({ page: 'chat', id: PRACTICE_BOT_ID, bots: true });
    } else if (next === 'todos') {
      showTarget({ page: 'todos' });
    } else {
      const step = coachFor(demoTasks(), null, false, Date.now());
      showTarget({ page: 'chat', id: next === 'chats' || step.zero ? demoData.open : step.task });
    }
  };

  useEffect(() => {
    if (complete) celebrate(zeroAt.current?.getBoundingClientRect());
  }, [complete]);

  // At the end ↵ goes on with the tour; before it, the app has every key.
  useEffect(() => {
    if (!complete) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      tell('done');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [complete]);

  if (stage !== 'shortcuts') {
    const topic = stage === 'chats'
      ? { title: tr('Give an agent a task'), body: tr('Start a chat with a goal and any files or links it needs. Your agent works in the background. Check Needs you for questions and results.'), next: tr('Show Bots'), go: 'bots' as const }
      : stage === 'bots'
        ? { title: tr('Let Bots handle recurring work'), body: tr('Give a Bot a standing job and a schedule. This one checks for dependency updates every night.'), next: tr('Show To-dos'), go: 'todos' as const }
        : { title: tr('Keep track in To-dos'), body: tr('See what’s open, who owns it, and what’s due. Open a to-do to see its details and related chats.'), next: tr('Try shortcuts'), go: 'shortcuts' as const };
    return (
      <section className="pr-coach pr-intro" aria-label={topic.title} key={stage} ref={aside} style={asideStyle}>
        <div className="pr-coach-head">
          <MascotFace size={46} />
          {/* The demo looks like the real app: say so, and that the setup goes on after it (a fresh tester took it for the end of setup). */}
          <span>{tr('Demo · setup continues after it')}</span>
          <Button size="sm" variant="ghost" onClick={() => tell('skip')} tip={tr('Skip the demo')}>{tr('Skip')}</Button>
        </div>
        <h2 className="pr-coach-say">{topic.title}</h2>
        <p className="pr-coach-why">{topic.body}</p>
        <div className="pr-coach-actions">
          {stage !== 'chats' && <Button size="sm" variant="ghost" onClick={() => show(stage === 'todos' ? 'bots' : 'chats')}>{tr('Back')}</Button>}
          <Button size="sm" variant="primary" onClick={() => show(topic.go)}>{topic.next}</Button>
        </div>
      </section>
    );
  }

  if (c.zero)
    return (
      <div className="pc-zero" role="status" aria-labelledby="pc-zero-title">
        <div className="pc-zero-card" ref={zeroAt}>
          <MascotFace size={74} />
          <h1 id="pc-zero-title">{tr('All set!')}</h1>
          <p>{tr('You just took your first steps in Dreamshift.')}</p>
          <Button variant="primary" size="lg" kbd="↵" onClick={() => tell('done')}>
            {tr('Continue')}
          </Button>
        </div>
      </div>
    );

  return (
    <section className="pr-coach" key={`${c.task}-${c.open}-${c.keys.join('')}`} aria-label={tr('Practice shortcuts')} ref={aside} style={asideStyle}>
      <div className="pr-coach-head">
        <MascotFace size={46} />
        <span>{tr('Practice shortcuts')}</span>
        <Button variant="ghost" size="sm" onClick={() => tell('skip')} tip={tr('Skip the demo')}>
          {tr('Skip')}
        </Button>
      </div>
      <h2 className="pr-coach-say" aria-live="polite">{tr(c.say)}</h2>
      <div className="pr-coach-keys">
        {c.type === 'tom' && <span className="pr-or">{tr('type “tom”, then')}</span>}
        {c.type === '…' && <span className="pr-or">{tr('type, then')}</span>}
        {c.keys.map((k) => (
          <Button key={k} variant="ghost" className="pr-key kb-key" aria-label={tr('Press {key}', { key: k })} onPointerDown={(e) => e.preventDefault()} onClick={() => {
            if (!c.open && (k === 'J' || k === 'K')) return showTarget({ page: 'chat', id: c.task });
            const key = k === '↵' ? 'Enter' : k === 'esc' ? 'Escape' : k.toLowerCase();
            (document.activeElement ?? window).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
          }}>
            <Kbd className="keycap">{k}</Kbd>
          </Button>
        ))}
      </div>
      <p className="pr-coach-why">{tr(c.why)}</p>
      <div className="pr-dots" role="progressbar" aria-label={tr('Practice shortcuts')} aria-valuenow={c.done} aria-valuemax={c.total}>
        {STEPS.map((s, i) => (
          <i key={s.task} className={i < c.done ? 'done' : i === c.done ? 'on' : ''} />
        ))}
      </div>
    </section>
  );
}

/** Puts the coach on the page (web/demo.tsx, practice mode). */
export function mountCoach() {
  const at = document.createElement('div');
  at.className = 'practice-coach';
  document.body.append(at);
  createRoot(at).render(<Coach />);
}
