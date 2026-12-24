import { NUMBERS, REL_UNITS, readReminder, resolveReminder, type ReminderContext } from './reminder-phrase.ts';

// Free-text times for Remind (H), like Superhuman: "2 days", "in 3 hours", "tomorrow morning", "fri 3pm",
// "next week", "weekend", "dec 24", "24.12. 9". Pure, tested in when.test.ts.

export const DAY = 24 * 3600_000;
const HOUR = 3600_000;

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
/** The Saturday or Sunday of the weekend the person is in, when its h:m is still ahead; weekdays mean the coming
 * Saturday; a weekend fully behind (Sunday after its time) means the one after that. */
const nextWeekend = (now: Date, h: number, m: number) => {
  const g = now.getDay();
  const sat = addDays(now, g === 0 ? -1 : 6 - g);
  const sunday = addDays(sat, 1);
  for (const d of [sat, sunday]) if (at(d, h, m).getTime() > now.getTime()) return d;
  return addDays(sat, 7);
};
/** Tomorrow at h:m. */
export const tomorrowAt = (now: Date, h: number, m = 0) => at(addDays(now, 1), h, m);
export function parseWhen(text: string, nowMs = Date.now()): number | null {
  return resolveReminder(readReminder(text), nowMs);
}

/** Translates a text for the web (web/i18n.ts useT); the default gives the English text, as the server needs it. */
export type Tr = (key: string, vars?: Record<string, string | number>) => string;
const plain: Tr = (k, v) => (v ? k.replace(/\{(\w+)\}/g, (m, x: string) => (x in v ? String(v[x]) : m)) : k);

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
  const year = d.getFullYear() !== now.getFullYear() ? { year: 'numeric' as const } : {};
  return new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', ...year, hour: 'numeric', minute: '2-digit' }).format(d);
};

// ── Autocomplete (like Superhuman): "2d" → "In 2 days"; "2" → in 2 hours, 2 days, 2 weeks, … and 2 PM / 2 AM;
// "tom" → tomorrow, tomorrow morning, …; "fri 3" → Friday 3 PM and Friday 3 AM. Every row has its exact time.

export type Suggestion = { label: string; at: number };

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const PART_NAMES = ['morning', 'afternoon', 'evening'];

/** The phrases autocomplete knows, in the order they are offered. */
function vocabulary(now: Date): string[] {
  const out = [...PART_NAMES.map((p) => `Tomorrow ${p}`), 'Tomorrow', 'Tonight', ...PART_NAMES.map((p) => `This ${p}`), 'Next week', 'Next month', 'This weekend', 'Day after tomorrow'];
  // Weekdays from tomorrow on, so "s" offers Saturday before Sunday on a Friday.
  for (let i = 1; i <= 7; i++) {
    const name = DAY_NAMES[(now.getDay() + i) % 7];
    out.push(...PART_NAMES.map((p) => `${name} ${p}`), name);
  }
  for (let i = 1; i <= 7; i++) out.push(`Next ${DAY_NAMES[(now.getDay() + i) % 7]}`);
  return out;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const hourLabel = (h: number, ap: 'am' | 'pm') => `${h} ${ap.toUpperCase()}`;

/** What the person may mean, best first; empty when nothing fits. */
export function suggestWhen(text: string, nowMs = Date.now(), max = 8): Suggestion[] {
  const s = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!s) return [];
  const now = new Date(nowMs);
  const out: Suggestion[] = [];
  const add = (label: string, at: number | null) => {
    if (at === null || at <= nowMs || out.some((o) => o.at === at)) return;
    out.push({ label, at });
  };
  const intent = readReminder(s);
  const exact = resolveReminder(intent, nowMs);

  // 1. A number and maybe the start of a unit: "2", "2d", "2 da", "in 3 w", "a w".
  const rel = s.match(/^(?:in )?(\d+(?:[.,]\d+)?|an?|one|two|three|four|five|six|seven|eight|nine|ten) ?([a-z]*)$/);
  if (rel) {
    const n = NUMBERS[rel[1]] ?? Number(rel[1].replace(',', '.'));
    const prefix = rel[2];
    const word = rel[1] === 'an' ? 'a' : rel[1].replace(',', '.');
    // Two digits after a dot are a time first: "17.30" is 17:30, then 17.3 hours.
    if (/[.,]\d\d$/.test(s) && exact !== null) add(labelFor(s, exact, now), exact);
    // A unit typed in full or as its short form comes first: "2 m" → minutes, then months.
    const units = [...REL_UNITS].sort((a, b) => Number(b.aliases.some(alias => alias === prefix)) - Number(a.aliases.some(alias => alias === prefix)));
    for (const u of units) {
      if (prefix && !u.aliases.some((a) => a.startsWith(prefix))) continue;
      const article = word === 'a' ? (u.one === 'hour' ? 'an' : 'a') : word;
      const label = `In ${article} ${n === 1 ? u.one : u.many}`;
      add(label, parseWhen(label, nowMs));
    }
    // A bare whole number can also be a time of day: "2" → 2 PM, 2 AM; "14" → 14:00.
    if (!prefix && /^\d{1,2}$/.test(rel[1])) addClockReadings('', intent);
    if (out.length) return out.slice(0, max);
  }

  // 2. A day (written out or started) and maybe a time: "fri 3" → Friday 3 PM / 3 AM.
  const m = s.match(/^(.*?) ?(\d{1,2})$/);
  if (m && m[1] && Number(m[2]) <= 12) {
    const words = m[1].split(' ');
    for (const name of vocabulary(now).filter(v => matches(words, v))) {
      const label = name + ' ' + m[2];
      const candidate = readReminder(label);
      if (candidate?.kind !== 'wall') continue;
      if (candidate.part && words.length < name.split(' ').length) continue;
      if (candidate.ambiguousHour) {
        addClockReadings(name, candidate);
      } else {
        // A bare hour that a part of the day put in the afternoon or evening says so: "tonight 9" is "Tonight 9 PM",
        // and "tonight 12" is "Tonight 12 AM" (the midnight that ends tonight), not noon.
        const hour = Number(m[2]);
        const shown = candidate.part && candidate.time?.[0];
        const half = (shown === 24 && hour === 12) || shown === hour + 24 ? 'am' : shown === hour + 12 ? 'pm' : null;
        add(half ? `${name} ${hourLabel(hour === 0 ? 12 : hour, half)}` : label, resolveReminder(candidate, nowMs));
      }
    }
    if (intent?.kind === 'wall' && intent.ambiguousHour) addClockReadings(cap(m[1]), intent);
  }

  // 3. Phrases that start like the text: "tom" → Tomorrow, Tomorrow morning, …
  const words = s.split(' ');
  // "Next Friday" only after a second word: "next" alone means next week or next month.
  for (const v of vocabulary(now)) if (matches(words, v) && !(words.length < 2 && /^Next [A-Z]/.test(v) && !/week|month/i.test(v))) add(v, parseWhen(v, nowMs));

  // 4. The exact reading (when no phrase above has the same time).
  if (exact !== null) add(labelFor(s, exact, now), exact);
  // "today 4:30" and "tomorrow 3:30" can mean the afternoon too, as "today 4" does.
  if (intent?.kind === 'wall' && intent.maybePm && intent.time) {
    const [h, m] = intent.time;
    const typed = new RegExp(`\\b${h}[:.]${String(m).padStart(2, '0')}\\b(?!\\.)`);
    add(cap(s.replace(typed, '$& PM')), resolveReminder({ ...intent, time: [h + 12, m] }, nowMs));
  }

  return out.slice(0, max);

  function addClockReadings(prefix: string, candidate: ReturnType<typeof readReminder>) {
    if (candidate?.kind !== 'wall' || !candidate.time) return;
    const [hour, minute] = candidate.time;
    const base = prefix ? prefix + ' ' : '';
    if (!candidate.ambiguousHour) {
      add(base + hour + ':00', resolveReminder(candidate, nowMs));
      return;
    }
    const choices = hour <= 7 || hour === 12 ? ['pm', 'am'] as const : ['am', 'pm'] as const;
    for (const half of choices) {
      const h = hour % 12 + (half === 'pm' ? 12 : 0);
      add(base + hourLabel(hour, half), resolveReminder({ ...candidate, time: [h, minute] }, nowMs));
    }
  }
}

/** Every typed word starts the matching word of the phrase: "tom eve" → "Tomorrow evening". */
function matches(words: string[], phrase: string) {
  const ps = phrase.toLowerCase().split(' ');
  return words.length <= ps.length && words.every((w, i) => ps[i].startsWith(w));
}

/** A readable name for an exact reading: the phrase it completes when that phrase means the same time, else the text with a capital. */
function labelFor(s: string, at: number, now: Date) {
  const words = s.split(' ');
  const full = vocabulary(now).find(
    (v) => v.toLowerCase() === s || (matches(words, v) && v.split(' ').length === words.length && parseWhen(v.toLowerCase(), now.getTime()) === at),
  );
  return full ?? cap(s.replace(/(\d) ?(am|pm)\b/g, (_, d, ap) => `${d} ${ap.toUpperCase()}`));
}

// ── An agent's suggested reminder time (a "remind" next step or option on a card): "+2h", "+30m", "+3d", "+1w", an
// ISO 8601 time ("2026-11-24T09:00:00+01:00"), or anything parseWhen reads ("tomorrow 9:00", "mon 9am"). Relative
// values count from `nowMs` (the click), so a card that waited a day still means "2 hours from now". Shared by the
// server (resolves the time when the person picks it) and the app (shows it). Null when it is not a future time.
export function remindAtOf(text: string, nowMs = Date.now(), context?: ReminderContext): number | null {
  return resolveReminder(readReminder(text), nowMs, context);
}

/** Four quick reminder picks (in 1 h, in 3 h, tomorrow 9:00, Monday 9:00), as the remind route accepts them. */
export function cardPresets(nowMs = Date.now()): { label: string; at: number }[] {
  const now = new Date(nowMs);
  return [
    { label: 'In 1 h', at: nowMs + HOUR }, // i18n-ignore: translated where shown
    { label: 'In 3 h', at: nowMs + 3 * HOUR }, // i18n-ignore: translated where shown
    { label: 'Tomorrow 9:00', at: tomorrowAt(now, 9).getTime() }, // i18n-ignore: translated where shown
    { label: 'Monday 9:00', at: at(nextWeekday(now, 1), 9).getTime() }, // i18n-ignore: translated where shown
  ];
}
