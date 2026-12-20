// The setup checklist's rules on the client (web/SetupChecklist.tsx): what only the browser knows (notifications),
// the counts, and when the sidebar shows the checklist. The items themselves are coded in server/setupitems.ts.
import type { SetupChecklist, SetupItemView } from "./api.ts";
import type { ClientOs } from "./device.ts";
import { t, whenAt } from "./i18n.ts";

export const SETUP_ITEMS_EVENT = "taskdesk:setup-items";

/** Notifications: the server cannot see this browser's permission; granted here counts as done. */
export function withBrowser(items: SetupItemView[], permission: string | null): SetupItemView[] {
  // i18n-ignore (data: the detail is translated where stateLine shows it)
  return items.map((i) => (i.id === "notify" && i.state !== "done" && permission === "granted" ? { ...i, state: "done", by: "detected", detail: "Allowed in this browser" } : i));
}

/** The steps for each device start with its name ("Windows: …"); these come first, in this order, on each device. */
const PREFER: Record<ClientOs, RegExp[]> = {
  mac: [/^Mac:/, /^iPhone:/],
  ios: [/^iPhone:/, /^Mac:/],
  windows: [/^Windows:/, /^Android:/],
  android: [/^Android:/, /^Windows:/],
  linux: [/^Linux:/, /^Android:/, /^Windows:/],
  other: [/^Android:/, /^Windows:/],
};

/**
 * What the viewer's device changes (`os` from web/device.ts): the steps for this device come first (the Windows
 * installer and the Windows pairing on Windows, Android before iPhone on anything but an Apple device).
 */
export function forDevice(items: SetupItemView[], os: ClientOs): SetupItemView[] {
  return items.map((i) => {
    let out = i;
    const steps = i.manual.steps;
    const first = PREFER[os].flatMap((re) => steps.filter((st) => re.test(st)));
    if (first.length) {
      const sorted = [...first, ...steps.filter((st) => !first.includes(st))];
      if (sorted.some((st, k) => st !== steps[k])) out = { ...out, manual: { ...out.manual, steps: sorted } };
    }
    return out;
  });
}

/** Done / all counted items (not-available and not-wanted ones do not count). */
export function progress(items: SetupItemView[]): { done: number; total: number; open: number; skipped: number; declined: number } {
  const counted = items.filter((i) => i.state !== "na" && i.state !== "declined");
  return {
    done: counted.filter((i) => i.state === "done").length,
    total: counted.length,
    open: counted.filter((i) => i.state === "todo" || i.state === "running").length,
    skipped: counted.filter((i) => i.state === "skipped").length,
    declined: items.filter((i) => i.state === "declined").length,
  };
}

/**
 * The checklist beside the setup session in two lists: what is still open on top, and below a divider everything
 * finished (done, later, not wanted), so done items never sit between open ones with gaps. Each list keeps the
 * server's order; not-available items are left out.
 */
export function railGroups(items: SetupItemView[]): { open: SetupItemView[]; finished: SetupItemView[] } {
  const shown = items.filter((i) => i.state !== "na");
  const isOpen = (i: SetupItemView) => i.state === "todo" || i.state === "running";
  return { open: shown.filter(isOpen), finished: shown.filter((i) => !isOpen(i)) };
}

/** "3 of 8 done · 2 later · 1 not wanted" */
export function progressLine(p: ReturnType<typeof progress>): string {
  return `${t("{done} of {total} done", { done: p.done, total: p.total })}${p.skipped ? ` · ${t("{n} later", { n: p.skipped })}` : ""}${p.declined ? ` · ${t("{n} not wanted", { n: p.declined })}` : ""}`;
}

/** The sidebar entry and the first-run open: only while items are open; gone when all are done, skipped or not wanted. */
export const showSetup = (c: SetupChecklist | null, items = c?.items ?? []) => !!c && progress(items).open > 0;

/** The sidebar's one "Set up" item hides by itself this long after the first start (the checklist stays in ⇧S). */
export const SETUP_BOX_DAYS = 14;

/** Whether the sidebar shows its one "Set up" item (setup items and the apps to get, AppsBox.tsx): something is open,
 *  the person did not hide it, and the first start is less than SETUP_BOX_DAYS ago. ⌘K "Show Set up in the sidebar" (`forced`)
 *  shows it again for this session. */
export function setupBoxShown(o: { open: number; apps: number; closed: boolean; onboardedAt: number | null; forced?: boolean; now?: number }): boolean {
  if (o.open + o.apps === 0) return false;
  if (o.forced) return true;
  if (o.closed) return false;
  return o.onboardedAt == null || (o.now ?? Date.now()) - o.onboardedAt < SETUP_BOX_DAYS * 86_400_000;
}

/** The line under an item's title. */
export function stateLine(i: SetupItemView): string {
  // The detail comes from the server's checks (server/routes/setup.ts): its fixed texts have German, names stay.
  const d = i.detail ? ` · ${t(i.detail)}` : "";
  if (i.state === "done") return `${i.by === "agent" ? t("Done by the setup agent") : i.by === "person" ? t("Done by you") : t("Done")}${d}`;
  if (i.state === "running") return `${t("Running in background")}${d}`;
  if (i.state === "skipped") return t("Later: skipped for now");
  if (i.state === "declined") return t("Not wanted");
  if (i.state === "na") return `${t("Not available here")}${d}`;
  return i.optional ? t("Optional") : t("To do");
}

/** A failed Cua Driver install on Windows (server/setupitems.ts `serverCuaState`): why, and when it tries again by itself. */
export function cuaFailedLine(detail: string, retryAt: number, now = Date.now()): string {
  return retryAt > now ? `${t(detail)} ${t("Dreamshift tries again on its own: {when}.", { when: whenAt(retryAt, now) })}` : t(detail);
}

/** The next item to look at after a change: the first open one after `from`, else the first open one. */
export function nextOpen(items: SetupItemView[], from: number): number {
  for (let k = 1; k <= items.length; k++) {
    const j = (from + k) % items.length;
    if (items[j].state === "todo") return j;
  }
  return from;
}
