// The toast at the bottom: what just happened, with Undo, Open it and Next task where they apply. App.tsx keeps its
// state; the design gallery shows it with a long text (the design audit checks it at every width).
import { useT } from "./i18n.ts";
import { Button } from "./ui.tsx";

export type ToastState = { text: string; undo?: boolean; next?: string; open?: string };

export function Toast({ toast, nextShortcut = true, onUndo, onOpen, onNext }: { toast: ToastState; nextShortcut?: boolean; onUndo: () => void; onOpen: () => void; onNext: () => void }) {
  const tr = useT();
  return (
    <div className="toast">
      {toast.text}
      {toast.undo && (
        <Button variant="ghost" size="sm" className="toast-undo" onClick={onUndo} tip={tr("Undo · Z")} data-hint="undo" kbd="Z">
          {tr("Undo")}
        </Button>
      )}
      {toast.open && (
        <Button variant="ghost" size="sm" className="toast-btn go" onClick={onOpen} tip={tr("Open that chat")}>
          {tr("Open it")}
        </Button>
      )}
      {toast.next && (
        <Button variant="ghost" size="sm" className="toast-btn go" onClick={onNext} tip={nextShortcut ? tr("Next chat that needs you · →") : tr("Next chat")} data-hint={nextShortcut ? "next" : undefined} kbd={nextShortcut ? "→" : undefined}>
          {tr("Next chat")}
        </Button>
      )}
    </div>
  );
}
