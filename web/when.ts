import { NUMBERS, NUMBER_WORDS, REL_UNITS, readReminder, resolveReminder, type ReminderContext } from './reminder-phrase.ts';
import { dateText } from './dayyear.ts';

// Free-text times for Remind (H), like Superhuman: "2 days", "in 3 hours", "tomorrow morning", "fri 3pm",
// "next week", "weekend", "dec 24", "24.12. 9". Pure, tested in when.test.ts.

export const DAY = 24 * 3600_000;

export const at = (base: Date, h: number, m = 0) => {
  const d = new Date(base);
  d.setHours(h, m, 0, 0);
  return d;
};
/** The start of the day `n` calendar days on; callers set the time. Not n × 24 hours: a day the clocks change is
 * shorter or longer, and where they jump at 23:00 this time of day may not exist on the day after. */
const addDays = (base: Date, n: number) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + n);
/** The start of the next such weekday (0 = Sunday), never today; callers set the time. */
export const nextWeekday = (now: Date, wd: number) => addDays(now, ((wd - now.getDay() + 7) % 7) || 7);
/** Tomorrow at h:m. */
export const tomorrowAt = (now: Date, h: number, m = 0) => at(addDays(now, 1), h, m);
export function parseWhen(text: string, nowMs = Date.now()): number | null {
  return resolveReminder(readReminder(text), nowMs);
}

/** Translates a text for the web (web/i18n.ts useT); the default gives the English text, as the server needs it. */
export type Tr = (key: string, vars?: Record<string, string | number>) => string;
// A "##" names the key's context (web/i18n.ts englishOf); English shows the text before it.
const plain: Tr = (key, v) => {
  const k = key.replace(/(?<=\S)##.*$/, '');
  return v ? k.replace(/\{(\w+)\}/g, (m, x: string) => (x in v ? String(v[x]) : m)) : k;
};

/** `locale`: the UI language's locale for weekday and month names (undefined: the system's, as the server needs). */
export const whenText = (ms: number, nowMs = Date.now(), tr: Tr = plain, locale?: string) => {
  const d = new Date(ms);
  const now = new Date(nowMs);
  const timeStr = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(d);
  const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  if (sameDay(d, now)) return tr('today {time}', { time: timeStr });
  if (sameDay(d, addDays(now, 1))) return tr('tomorrow {time}', { time: timeStr });
  if (ms >= nowMs && ms - nowMs < 6 * DAY) return `${new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(d)} ${timeStr}`;
  // Another year's day names its year: "Fri, Dec 17, 2027", never "Fri, Dec 17" (a day just behind).
  return dateText(ms, nowMs, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }, locale);
};

// ── Autocomplete (like Superhuman): "2d" → "In 2 days"; "2" → in 2 hours, 2 days, 2 weeks, … and 2 PM / 2 AM;
// "tom" → tomorrow, tomorrow morning, …; "fri 3" → Friday 3 PM and Friday 3 AM. Every row has its exact time.

export type Suggestion = { label: string; at: number };

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
type PartName = 'morning' | 'afternoon' | 'evening';
const PART_NAMES: PartName[] = ['morning', 'afternoon', 'evening'];

/** A phrase autocomplete offers: `en` is what the reader reads (and what English shows), `shown` the row's text. */
type Phrase = { en: string; shown: string };

/** The rows' texts in the app's language. Literal keys, so the i18n check sees each of them. */
function partOf(day: 'Tomorrow' | 'This' | number, part: PartName, tr: Tr, dayName: string): string {
  if (day === 'Tomorrow') return part === 'morning' ? tr('Tomorrow morning') : part === 'afternoon' ? tr('Tomorrow afternoon') : tr('Tomorrow evening');
  if (day === 'This') return part === 'morning' ? tr('This morning') : part === 'afternoon' ? tr('This afternoon') : tr('This evening');
  return part === 'morning' ? tr('{day} morning', { day: dayName }) : part === 'afternoon' ? tr('{day} afternoon', { day: dayName }) : tr('{day} evening', { day: dayName });
}
function relText(n: string, count: number, unit: string, article: boolean, tr: Tr): string {
  const one = count === 1 || article;
  switch (unit) {
    case 'minute': return article ? tr('In a minute') : one ? tr('In {n} minute', { n }) : tr('In {n} minutes', { n });
    case 'hour': return article ? tr('In an hour') : one ? tr('In {n} hour', { n }) : tr('In {n} hours', { n });
    case 'day': return article ? tr('In a day') : one ? tr('In {n} day', { n }) : tr('In {n} days', { n });
    case 'week': return article ? tr('In a week') : one ? tr('In {n} week', { n }) : tr('In {n} weeks', { n });
    default: return article ? tr('In a month') : one ? tr('In {n} month', { n }) : tr('In {n} months', { n });
  }
}

/** The phrases autocomplete knows, in the order they are offered. Weekday names in the app's language (`locale`). */
function vocabulary(now: Date, tr: Tr = plain, locale?: string): Phrase[] {
  const dayName = (wd: number) => {
    if (!locale) return DAY_NAMES[wd];
    // 15 Nov 2026 is a Sunday. Spanish and French write it small ("el próximo lunes"); a row starts with a capital.
    return new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(new Date(2026, 10, 15 + wd));
  };
  const out: Phrase[] = [
    ...PART_NAMES.map((p) => ({ en: `Tomorrow ${p}`, shown: partOf('Tomorrow', p, tr, '') })),
    { en: 'Tomorrow', shown: tr('Tomorrow') },
    { en: 'Tonight', shown: tr('Tonight') },
    ...PART_NAMES.map((p) => ({ en: `This ${p}`, shown: partOf('This', p, tr, '') })),
    { en: 'Next week', shown: tr('Next week') },
    { en: 'Next month', shown: tr('Next month##when') },
    { en: 'This weekend', shown: tr('This weekend') },
    { en: 'Day after tomorrow', shown: tr('Day after tomorrow') },
  ];
  // Weekdays from tomorrow on, so "s" offers Saturday before Sunday on a Friday.
  for (let i = 1; i <= 7; i++) {
    const wd = (now.getDay() + i) % 7;
    out.push(...PART_NAMES.map((p) => ({ en: `${DAY_NAMES[wd]} ${p}`, shown: partOf(wd, p, tr, dayName(wd)) })), { en: DAY_NAMES[wd], shown: dayName(wd) });
  }
  for (let i = 1; i <= 7; i++) {
    const wd = (now.getDay() + i) % 7;
    out.push({ en: `Next ${DAY_NAMES[wd]}`, shown: tr('Next {day}', { day: dayName(wd) }) });
  }
  return out.map((v) => ({ en: v.en, shown: cap(v.shown) }));
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const hourLabel = (h: number, ap: 'am' | 'pm') => `${h} ${ap.toUpperCase()}`;

// A number, in digits or in the reader's words (NUMBER_WORDS), and maybe the start of a unit.
const relStart = new RegExp(String.raw`^(?:in )?(\d+(?:[.,]\d+)?|${NUMBER_WORDS}) ?(\p{L}*)$`, 'u');

/** What the person may mean, best first; empty when nothing fits. Each row's time comes from its English phrase; its
 *  label is in the app's language (`tr`, `locale`: web/i18n.ts useT and uiLocale), and the typed words match the
 *  English phrase or that label ("morgen fr" finds "Morgen früh"). Without them the rows are English. */
export function suggestWhen(text: string, nowMs = Date.now(), max = 8, tr: Tr = plain, locale?: string): Suggestion[] {
  const s = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!s) return [];
  const now = new Date(nowMs);
  const out: Suggestion[] = [];
  const add = (label: string, at: number | null) => {
    if (at === null || at <= nowMs || out.some((o) => o.at === at)) return;
    out.push({ label, at });
  };
  const vocab = vocabulary(now, tr, locale);
  const fits = (words: string[], v: Phrase) => matches(words, v.en) || matches(words, v.shown);
  // A clock time as the app's language writes it ("15:00"); English keeps "3 PM" and "14:00".
  const clock = (h: number, m: number, en: string) =>
    locale ? new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(new Date(2026, 0, 1, h % 24, m)) : en;
  const intent = readReminder(s);
  const exact = resolveReminder(intent, nowMs);

  // 1. A number and maybe the start of a unit: "2", "2d", "2 da", "in 3 w", "a w".
  const rel = s.match(relStart);
  if (rel) {
    const n = NUMBERS[rel[1]] ?? Number(rel[1].replace(',', '.'));
    const prefix = rel[2];
    // "a" stays an article; any other number word becomes its digits.
    const article = rel[1] === 'a' || rel[1] === 'an';
    const word = article ? 'a' : Object.hasOwn(NUMBERS, rel[1]) ? String(n) : rel[1].replace(',', '.');
    // Two digits after a dot are a time first: "17.30" is 17:30, then 17.3 hours.
    if (/[.,]\d\d$/.test(s) && exact !== null) add(labelFor(s, exact, vocab), exact);
    // A unit typed in full or as its short form comes first: "2 m" → minutes, then months.
    const units = [...REL_UNITS].sort((a, b) => Number(b.aliases.some(alias => alias === prefix)) - Number(a.aliases.some(alias => alias === prefix)));
    for (const u of units) {
      if (prefix && !u.aliases.some((a) => a.startsWith(prefix))) continue;
      const en = `In ${article ? (u.one === 'hour' ? 'an' : 'a') : word} ${n === 1 ? u.one : u.many}`;
      add(relText(locale && !article ? new Intl.NumberFormat(locale).format(Number(word)) : word, n, u.one, article, tr), parseWhen(en, nowMs));
    }
    // A bare whole number can also be a time of day: "2" → 2 PM, 2 AM; "14" → 14:00.
    if (!prefix && /^\d{1,2}$/.test(rel[1])) addClockReadings(null, intent);
    if (out.length) return out.slice(0, max);
  }

  // 2. A day (written out or started) and maybe a time: "fri 3" → Friday 3 PM / 3 AM.
  const m = s.match(/^(.*?) ?(\d{1,2})$/);
  if (m && m[1] && Number(m[2]) <= 12) {
    const words = m[1].split(' ');
    for (const name of vocab.filter((v) => fits(words, v))) {
      const candidate = readReminder(name.en + ' ' + m[2]);
      if (candidate?.kind !== 'wall') continue;
      if (candidate.part && words.length < name.en.split(' ').length) continue;
      if (candidate.ambiguousHour) {
        addClockReadings(name.shown, candidate);
      } else {
        // A bare hour that a part of the day put in the afternoon or evening says so: "tonight 9" is "Tonight 9 PM",
        // and "tonight 12" is "Tonight 12 AM" (the midnight that ends tonight), not noon.
        const hour = Number(m[2]);
        const shown = candidate.part && candidate.time?.[0];
        const half = (shown === 24 && hour === 12) || shown === hour + 24 ? 'am' : shown === hour + 12 ? 'pm' : null;
        const h = half ? (half === 'am' ? hour % 12 : hour % 12 + 12) : hour;
        add(`${name.shown} ${clock(h, 0, half ? hourLabel(hour === 0 ? 12 : hour, half) : m[2])}`, resolveReminder(candidate, nowMs));
      }
    }
    if (intent?.kind === 'wall' && intent.ambiguousHour) addClockReadings(cap(m[1]), intent);
  }

  // 3. Phrases that start like the text: "tom" → Tomorrow, Tomorrow morning, …
  const words = s.split(' ');
  // "Next Friday" only after a second word: "next" alone means next week or next month.
  for (const v of vocab) if (fits(words, v) && !(words.length < 2 && /^Next [A-Z]/.test(v.en) && !/week|month/i.test(v.en))) add(v.shown, parseWhen(v.en, nowMs));

  // 4. The exact reading (when no phrase above has the same time).
  if (exact !== null) add(labelFor(s, exact, vocab), exact);
  // "today 4:30" and "tomorrow 3:30" can mean the afternoon too, as "today 4" does.
  if (intent?.kind === 'wall' && intent.maybePm && intent.time) {
    const [h, mm] = intent.time;
    const typed = new RegExp(`\\b${h}[:.]${String(mm).padStart(2, '0')}\\b(?!\\.)`);
    add(cap(s.replace(typed, (t) => clock(h + 12, mm, `${t} PM`))), resolveReminder({ ...intent, time: [h + 12, mm] }, nowMs));
  }

  return out.slice(0, max);

  /** `prefix`: the row's day as shown, or the typed text; null for a bare hour. */
  function addClockReadings(prefix: string | null, candidate: ReturnType<typeof readReminder>) {
    if (candidate?.kind !== 'wall' || !candidate.time) return;
    const [hour, minute] = candidate.time;
    const base = prefix ? prefix + ' ' : '';
    if (!candidate.ambiguousHour) {
      add(base + clock(hour, 0, hour + ':00'), resolveReminder(candidate, nowMs));
      return;
    }
    const choices = hour <= 7 || hour === 12 ? ['pm', 'am'] as const : ['am', 'pm'] as const;
    for (const half of choices) {
      const h = hour % 12 + (half === 'pm' ? 12 : 0);
      add(base + clock(h, minute, hourLabel(hour, half)), resolveReminder({ ...candidate, time: [h, minute] }, nowMs));
    }
  }

  /** A readable name for an exact reading: the phrase it completes when that phrase means the same time, else the text with a capital. */
  function labelFor(typed: string, at: number, phrases: Phrase[]) {
    const ws = typed.split(' ');
    const full = phrases.find(
      (v) => v.en.toLowerCase() === typed || v.shown.toLowerCase() === typed || (fits(ws, v) && v.en.split(' ').length === ws.length && parseWhen(v.en.toLowerCase(), nowMs) === at),
    );
    return full?.shown ?? cap(typed.replace(/(\d) ?(am|pm)\b/g, (_, d, ap) => `${d} ${ap.toUpperCase()}`));
  }
}

/** Every typed word starts the matching word of the phrase: "tom eve" → "Tomorrow evening". */
function matches(words: string[], phrase: string) {
  const ps = phrase.toLowerCase().split(' ');
  return words.length <= ps.length && words.every((w, i) => ps[i].startsWith(w));
}

// ── An agent's suggested reminder time (a "remind" next step or option on a card): "+2h", "+30m", "+3d", "+1w", an
// ISO 8601 time ("2026-11-24T09:00:00+01:00"), or anything parseWhen reads ("tomorrow 9:00", "mon 9am"). Relative
// values count from `nowMs` (the click), so a card that waited a day still means "2 hours from now". Shared by the
// server (resolves the time when the person picks it) and the app (shows it). Null when it is not a future time.
export function remindAtOf(text: string, nowMs = Date.now(), context?: ReminderContext): number | null {
  return resolveReminder(readReminder(text), nowMs, context);
}
