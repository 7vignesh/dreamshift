// The welcome tour's practice (P0): the real app in demo mode (web/demo.html?practice=1: the sample tasks of
// web/demo.json, answered in the page, nothing leaves the device) with the coach card on top (web/PracticeCoach.tsx).
// No copy of the app's screens: whatever the app looks like, the practice looks the same. The page tells this frame
// when the practice is over or skipped (PRACTICE_MESSAGE). Rules: web/practice.ts.
import { escUsed } from './typing.ts';
import { useEffect, useRef } from 'react';
import { useT } from './i18n.ts';
import { PRACTICE_MESSAGE, type PracticeEnd } from './practice.ts';

/** The demo page next to this one: the web app's /demo.html, or the desktop app's own copy next to where.html. */
const PRACTICE_URL = 'demo.html?practice=1';

export function Practice({ onDone, onEnd }: { onDone: () => void; onEnd: () => void }) {
  const tr = useT();
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== location.origin || e.source !== frame.current?.contentWindow) return;
      const d = e.data as { type?: string; end?: PracticeEnd } | null;
      if (d?.type !== PRACTICE_MESSAGE) return;
      if (d.end === 'done' || d.end === 'skip') onDone();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onDone]);
  // Esc out here (before the frame has the focus) ends the tour, as on every screen.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') (escUsed(e), onEnd());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onEnd]);
  return (
    <iframe
      ref={frame}
      className="pr-frame"
      src={PRACTICE_URL}
      title={tr('Practice with demo chats')}
      // The keys belong to the practice at once.
      onLoad={() => frame.current?.contentWindow?.focus()}
    />
  );
}
