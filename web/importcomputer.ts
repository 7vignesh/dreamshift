// Import from your computer: the rules the list follows in the tour and in Settings alike (web/ImportComputer.tsx).
import type { ImportPart, ImportPartId, ImportResult } from "./api.ts";
import { t } from "./i18n.ts";

/** Parts that start unticked everywhere, whatever the scan says: a password file is the person's own choice. */
export const NEVER_TICKED: ImportPartId[] = ["passwords"];

/** The parts ticked when a scan comes in. */
export const firstTicks = (parts: ImportPart[]): Set<ImportPartId> => new Set(parts.filter((p) => p.importable && p.tick && !NEVER_TICKED.includes(p.id)).map((p) => p.id));

/** The key a part's tick box answers to (1–9 in list order, only parts with a tick box). */
export function partKeys(parts: ImportPart[]): Partial<Record<ImportPartId, string>> {
  const out: Partial<Record<ImportPartId, string>> = {};
  let n = 0;
  for (const p of parts) if (p.importable && n < 9) out[p.id] = String(++n);
  return out;
}

/** After an import the list ends there (Done), so nobody imports the same parts again and again: Back to the list
 *  shows only when a part failed, and ticks only the failed parts (what is in already stays unticked). */
export const retryTicks = (results: ImportResult[]): Set<ImportPartId> => new Set(results.filter((r) => r.state === "failed").map((r) => r.id));

/** The tour's one primary button: import and go on while something is ticked, else go on. After an import: go on. */
export function tourButton(o: { ticked: number; busy: boolean; reading?: boolean; unread?: boolean; failed?: boolean; results: ImportResult[] | null }): { label: string; keys: string; action: "import" | "next" | "wait" | "scan" } {
  if (o.busy) return { label: o.reading ? t("Reading…") : t("Importing…"), keys: "", action: "wait" };
  // Not read yet: the first press reads the computer (its question comes only then, after the explanation).
  if (o.unread) return { label: t("Read my computer"), keys: "↵", action: "scan" };
  // The read failed: read again (Skip stays beside it).
  if (o.failed) return { label: t("Try again"), keys: "↵", action: "scan" };
  if (o.results || o.ticked === 0) return { label: t("Continue"), keys: "↵", action: "next" };
  return { label: t("Import and continue"), keys: "⌘↵", action: "import" };
}

/** The badge of a part without a tick box, guide or button: the scan found nothing of it there ("none"), or it
 *  cannot come for a reason (its `why`, e.g. no command line on Windows): never the same word for both. */
export const partBadge = (p: ImportPart): "none" | "unavailable" => (p.none && !p.why ? "none" : "unavailable");
