// The usage cap of an account: up to how much of its 5-hour and weekly window Dreamshift uses it, then tasks go on with
// the next account. The same form for Claude, Codex and Antigravity accounts (ModelsPage.tsx); the server's rule is
// serveraccounts.ts overCap (Claude) and fallback.ts overWindowCap (Codex, Antigravity).
import { escUsed } from './typing.ts';
import { useState, type KeyboardEvent } from 'react';
import type { UsageCap } from './api.ts';
import { Button } from './ui.tsx';
import { Input } from './components/ui/input.tsx';
import { Label } from './components/ui/label.tsx';
import { t, useT } from './i18n.ts';
import { parseNumber } from './textin.ts';

/** The text of an account's usage cap, e.g. "5 h 80 % · week 90 %"; empty when it has none. */
export const capText = (cap: UsageCap | null | undefined) =>
  [cap?.fiveHour ? `5 h ${cap.fiveHour} %` : '', cap?.sevenDay ? t('week {pct} %', { pct: cap.sevenDay }) : ''].filter(Boolean).join(' · ');

/** The usage cap of an account (Claude, Codex, Antigravity): up to how much of each window its tasks use; then they go on with the next account. */
export function CapForm({ a, onSave, onCancel }: { a: { cap?: UsageCap | null }; onSave: (cap: { fiveHour: number | null; sevenDay: number | null }) => void; onCancel: () => void }) {
  const tr = useT();
  const [five, setFive] = useState(a.cap?.fiveHour ? String(a.cap.fiveHour) : '');
  const [week, setWeek] = useState(a.cap?.sevenDay ? String(a.cap.sevenDay) : '');
  // Whole percents from 0 to 100; empty, 0 and 100 all mean no cap (the server's normalizeCap reads them the same way),
  // so a cap can always be set back to the full window.
  // "８０" from a Chinese or Japanese keyboard is 80 (textin.ts).
  const num = (v: string) => {
    const n = v.trim() ? (parseNumber(v) ?? 0) : 0;
    return n > 0 && n < 100 ? n : null;
  };
  const bad = (v: string) => {
    const n = parseNumber(v);
    return !!v.trim() && !(n !== null && Number.isInteger(n) && n >= 0 && n <= 100);
  };
  const invalid = bad(five) || bad(week);
  const save = () => !invalid && onSave({ fiveHour: num(five), sevenDay: num(week) });
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Enter') (e.preventDefault(), save());
    if (e.key === 'Escape') (escUsed(e), onCancel());
  };
  return (
    <div className="mrow-form cap-form">
      <span className="muted small">{tr("Stop using this account at")}</span>
      <Label>
        <Input className="plain" inputMode="numeric" autoFocus value={five} onChange={(e) => setFive(e.target.value)} onKeyDown={keys} placeholder="–" aria-label={tr("5-hour cap in percent")} />
        {tr("% of 5 h")}
      </Label>
      <Label>
        <Input className="plain" inputMode="numeric" value={week} onChange={(e) => setWeek(e.target.value)} onKeyDown={keys} placeholder="–" aria-label={tr("Weekly cap in percent")} />
        {tr("% of the week")}
      </Label>
      <span className="mrow-fill" />
      <Button variant="ghost" size="sm" onClick={onCancel}>
        {tr("Cancel")}
      </Button>
      <Button variant="primary" size="sm" disabled={invalid} onClick={save} tip={tr("Empty, 0 or 100: no cap, up to the limit")}>
        {tr("Save")}
      </Button>
    </div>
  );
}
