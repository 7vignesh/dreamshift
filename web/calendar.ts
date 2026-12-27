// Date helpers for the pickers in DatePick.tsx (pure, tested in calendar.test.ts).
import { t, uiLocale } from "./i18n.ts";
import { dateText } from "./dayyear.ts";
const pad = (n: number) => String(n).padStart(2, "0");
/** "YYYY-MM-DD" of a local date. */
export const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const parseDay = (v: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
};
export const plusDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

/** The 42 days (6 weeks, Monday first) the calendar shows for the month of `month`. */
export function monthGrid(month: Date): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const back = (first.getDay() + 6) % 7; // days since Monday
  return Array.from({ length: 42 }, (_, i) => plusDays(first, i - back));
}

/** Full spoken label, including the month and year for days that spill into the grid. */
export function calendarDayFormatter(locale?: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

/** A short label for a day: Today, Tomorrow, Yesterday, else "Wed 16 Dec" (with the year when it is not this year). */
export function dayLabel(v: string, now = new Date()): string {
  const d = parseDay(v);
  if (!d) return "";
  const diff = Math.round((d.getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 864e5);
  if (diff === 0) return t("Today");
  if (diff === 1) return t("Tomorrow");
  if (diff === -1) return t("Yesterday");
  return dateText(d.getTime(), now.getTime(), { weekday: "short", day: "numeric", month: "short" }, uiLocale());
}

/** Times every 30 minutes from 6:00 to 23:30, plus the current value when it is in between. "" = no time. */
export function timeOptions(value: string): string[] {
  const all: string[] = [];
  for (let h = 6; h < 24; h++) for (const m of [0, 30]) all.push(`${pad(h)}:${pad(m)}`);
  if (value && !all.includes(value)) all.push(value);
  return all.sort();
}

