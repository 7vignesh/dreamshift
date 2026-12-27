// "How long ago" for every place that says it (#859): Bots, Browser, Issues, the sessions dialog, AI providers, the
// usage page, and the chat's compact times (agoShort). One rule, so the same span reads the same everywhere.
// Pure, tested in ago.test.ts. The words follow the UI language (web/i18n.ts; English when none is set).
import { t, uiLocale } from "./i18n.ts";
import { dateText } from "./dayyear.ts";

/**
 * Formats how long ago `at` was relative to `now` (both epoch ms) in one of three modes:
 * - default: "just now", "5 min ago", "2 h ago" (< 48 h), "3 days ago"; with `dayAfter`, from that many days on the
 *   day itself ("18 Dec", another year's with its year).
 * - `seconds`: "now" (< 5 s, clamped at 0), "12 s ago", "3 min ago", "2 h ago".
 * - `date`: "just now" (< 60 s), "3 min ago", "2 h ago" (< 24 h), else locale short date (day + short month).
 */
export function agoText(at: number, now: number, opts?: { seconds?: boolean; date?: boolean; dayAfter?: number }): string {
  // Each unit is rounded before it is compared, so a time just under an hour reads "1 h ago", never "60 min ago"
  // (and "2 d ago", never "48 h ago").
  if (opts?.seconds) {
    const s = Math.max(0, Math.round((now - at) / 1000));
    if (s < 5) return t("now");
    if (s < 60) return t("{n} s ago", { n: s });
    const m = Math.round(s / 60);
    return m < 60 ? t("{n} min ago", { n: m }) : t("{n} h ago", { n: Math.round(s / 3600) });
  }
  if (opts?.date) {
    const s = Math.round((now - at) / 1000);
    if (s < 60) return t("just now");
    const m = Math.round(s / 60);
    if (m < 60) return t("{n} min ago", { n: m });
    const h = Math.round(s / 3600);
    if (h < 24) return t("{n} h ago", { n: h });
    return dayMonth(at, now);
  }
  const m = Math.round((now - at) / 60_000);
  if (m < 1) return t("just now");
  if (m < 60) return t("{n} min ago", { n: m });
  const h = Math.round(m / 60);
  if (h < 48) return t("{n} h ago", { n: h });
  const d = Math.round(m / 1440);
  return opts?.dayAfter !== undefined && d >= opts.dayAfter ? dayMonth(at, now) : t("{n} days ago", { n: d });
}

/** "18 Dec" for a day of this year; another year's day names its year ("20 Dec 2025"), so "5 Jan" seen on
 *  3 Jan 2027 never reads as two days ago. `locale`: the UI's (uiLocale) unless the caller has its own. */
export function dayMonth(at: number, now: number, locale: string | string[] | undefined = uiLocale()): string {
  return dateText(at, now, { day: "numeric", month: "short" }, locale);
}

/** A time days away with its day ("Fri 25 Dec, 15:00"): a weekday alone reads as today for a time a week away
 *  (Server Security's "Pause for 7 days"). The phones show the date with the time too (ServerGuard.dateTime). */
export function dayAndTime(at: number, locale: string | string[] | undefined = uiLocale()): string {
  return new Date(at).toLocaleString(locale, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** When a limit resets that is more than a day away: "Fri, 9:00 AM" within six days, else its day ("1 Jan"): a weekday
 *  alone reads as this week for a monthly limit. The phones show the date too (resetText, RemindTimes.text). */
export function resetDay(at: number, now: number, locale: string | string[] | undefined = uiLocale()): string {
  if (at - now >= 6 * 86_400_000) return dayMonth(at, now, locale);
  return new Intl.DateTimeFormat(locale, { weekday: "short", hour: "numeric", minute: "2-digit" }).format(at);
}

/** A compact age for a chat's message times and list rows: "now" (< 1 min), "5m", "5h", "5d", "3w", "4mo", "2y" (in
 *  German "5 Min.", "5 Std."). Floors, so "5h" means at least 5 hours. */
export function agoShort(at: number, now: number): string {
  const m = Math.floor(Math.max(0, now - at) / 60_000);
  if (m < 1) return t("now");
  if (m < 60) return t("{n}m", { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return t("{n}h", { n: h });
  const d = Math.floor(h / 24);
  if (d < 14) return t("{n}d", { n: d });
  if (d < 60) return t("{n}w", { n: Math.floor(d / 7) });
  if (d < 365) return t("{n}mo", { n: Math.floor(d / 30) });
  return t("{n}y", { n: Math.floor(d / 365) });
}
