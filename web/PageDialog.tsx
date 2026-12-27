// The page in the server browser asks (web/pagedialog.ts): "Leave site?" on unsaved changes, or its own alert, confirm
// or prompt. The app's own confirm box; the answer goes back to the page ({t:'dialog'}), which waits until then.
// Keys: the focus starts on Stay/Cancel (Enter answers it), Tab moves to Leave/OK, Esc is Stay/Cancel; in a prompt's
// field Enter is OK.
import { useEffect, useRef, useState } from 'react';
import { useT } from './i18n.ts';
import { Input } from './components/ui/input.tsx';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from './components/ui/alert-dialog.tsx';
import { pageDialogText, type PageDialog } from './pagedialog.ts';

export function PageDialogBox({ dialog, onAnswer }: { dialog: PageDialog | null; onAnswer: (id: string, accept: boolean, text?: string) => void }) {
  const tr = useT();
  const [text, setText] = useState('');
  const t = dialog ? pageDialogText(dialog) : null;
  useEffect(() => setText(t?.field ?? ''), [dialog?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // A button closes the box too (onOpenChange): the page gets one answer per question.
  const answered = useRef<string | null>(null);
  const answer = (accept: boolean) => {
    if (!dialog || answered.current === dialog.id) return;
    answered.current = dialog.id;
    onAnswer(dialog.id, accept, t?.field !== null && accept ? text : undefined);
  };
  return (
    <AlertDialog open={!!dialog} onOpenChange={(o) => o || answer(false)}>
      {dialog && t && (
        <AlertDialogContent
          // Keys typed in the box stay there: the live view and the page never see them.
          onKeyDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{tr(t.title, t.titleVars)}</AlertDialogTitle>
            {/* The page's own text as plain text (never markup); Chrome's words for "Leave site?". */}
            <AlertDialogDescription className={t.bodyKey || t.message ? 'bp-dialog-text' : 'sr-only'}>{t.bodyKey ? tr(t.bodyKey) : t.message || tr(t.title, t.titleVars)}</AlertDialogDescription>
          </AlertDialogHeader>
          {t.field !== null && (
            <Input
              autoFocus
              aria-label={tr('Your answer')}
              value={text}
              onChange={(e) => setText(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                answer(true);
              }}
            />
          )}
          <AlertDialogFooter>
            {t.cancel && <AlertDialogCancel onClick={() => answer(false)}>{tr(t.cancel)}</AlertDialogCancel>}
            <AlertDialogAction variant={t.danger ? 'destructive' : 'default'} onClick={() => answer(true)}>
              {tr(t.accept)}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      )}
    </AlertDialog>
  );
}
