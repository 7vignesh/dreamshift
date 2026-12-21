import assert from "node:assert/strict";
import { test } from "node:test";
import { cronText, nextRunText } from "./cron.ts";
import { setLang, type Lang } from "./i18n.ts";

setLang("en");
// The date follows the system's locale, as in the app (en-GB: "1 Jan", en-US: "Jan 1"), like ago.test.ts.
const monthDay = (m: number, d: number) =>
  new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(2024, m - 1, d)));
// The weekday too: the app's English falls back to the system's locale (uiLocale), so the test must not hardcode "Monday".
const weekDay = (d: number, style: "long" | "short" = "long") =>
  new Intl.DateTimeFormat(undefined, { weekday: style, timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, 7 + d)));

const CASES: [string, string, string?][] = [
  ["*/5 * * * *", "Every 5 min"],
  ["0,30 * * * *", "Every 30 min"],
  ["0 * * * *", "Every hour"],
  ["20 * * * *", "Every hour", "Hourly at :20"],
  ["0 */2 * * *", "Every 2 hours"],
  ["30 */2 * * *", "Every 2 hours", "Every 2 hours at :30"],
  ["5 */3 * * 1-5", "Every 3 hours, weekdays", "Every 3 hours at :05, weekdays"],
  ["0 8 * * *", "Every day at 8:00"],
  ["30 7 * * *", "Every day at 7:30"],
  ["0 8,13 * * *", "Every day at 8:00 and 13:00"],
  ["0 8,12,16 * * *", "Every day at 8:00, 12:00 and 16:00"],
  ["0 9 * * 1-5", "Every weekday at 9:00"],
  ["0 9 * * 6,0", "Every weekend day at 9:00"],
  ["0 9 * * 1", `Every ${weekDay(1)} at 9:00`],
  ["0 9 * * 1,3,5", `${weekDay(1, "short")}, ${weekDay(3, "short")} and ${weekDay(5, "short")} at 9:00`],
  ["0 9 1 * *", "Monthly on the 1st at 9:00"],
  ["0 9 15 * *", "Monthly on the 15th at 9:00"],
  ["0 9 22 * *", "Monthly on the 22nd at 9:00"],
  ["0 9 1 */3 *", "Every 3 months on the 1st at 9:00"],
  ["0 9 1 1 *", `Every year on ${monthDay(1, 1)} at 9:00`],  ["0 8-18 * * 1-5", "Every hour, 8:00–18:00, weekdays"],
  ["*/15 8-18 * * 1-5", "Every 15 min, 8:00–18:45, weekdays"],
  ["30 8-18 * * *", "Every hour, 8:30–18:30"],
  ["35,5,35 * * * *", "Every 30 min"],
  // All seven days, also with 7 as Sunday (server/cronzone.ts runs these every day).
  ["0 9 * * 0-6", "Every day at 9:00"],
  ["0 9 * * 1-7", "Every day at 9:00"],
  ["0 9 * * 0-7", "Every day at 9:00"],
  ["*/15 8-18 * * 0-6", "Every 15 min, 8:00–18:45"],
  ["0 9 29 2 *", `Every year on ${monthDay(2, 29)} at 9:00`],];

test("cronText: plain words, a time only for a fixed day time", () => {
  for (const [cron, brief, full] of CASES) {
    assert.equal(cronText(cron, true), brief, cron);
    assert.equal(cronText(cron), full ?? brief, cron);
  }
});

test("cronText: a step of 1 is every value, never \"Every 1 hours\"", () => {
  assert.equal(cronText("0 */1 * * *"), "Every hour");
  assert.equal(cronText("0 9 1 */1 *"), "Monthly on the 1st at 9:00");
});

test("cronText: what it cannot say plainly stays the cron line", () => {
  for (const cron of ["0 9 31 4 *", "0 9 30 2 *", "0 9 1 13 *", "0 9 1,15 * *", "0 9 * * mon", "0 9 1 1-3 *", "0 9 * * ,1", "0 9 * * 1,", "0 9 * * 1-2-3", "0, * * * *", "0- * * * *", "*/7 */2 * * *x", "5 9", "garbage"]) assert.equal(cronText(cron), cron, cron);
});

// #4914: "Monthly" and "Every N months" only for a day every month it names has (February with 29 days, as the yearly
// words): else the job runs less often than the words say, and the cron line stays.
test("cronText: a day some of its months do not have is not called monthly", () => {
  for (const cron of ["0 9 30 * *", "0 9 31 * *", "0 9 31 */2 *", "0 9 31 */3 *", "0 9 31 */4 *", "0 9 31 */1 *"]) {
    assert.equal(cronText(cron), cron, cron);
    assert.equal(cronText(cron, true), cron, cron);
  }
  assert.equal(cronText("0 9 29 * *"), "Monthly on the 29th at 9:00");
  assert.equal(cronText("0 9 28 * *"), "Monthly on the 28th at 9:00");
  // Every month */2 names (January, March, May, July, September, November) has a 30th, and */6 (January, July) a 31st;
  // */4 (January, May, September) has no 31st in September, so it stays the cron line above.
  assert.equal(cronText("0 9 30 */2 *"), "Every 2 months on the 30th at 9:00");
  assert.equal(cronText("0 9 31 */6 *"), "Every 6 months on the 31st at 9:00");
});

test("cronText: an uneven schedule is never described as a fixed interval", () => {
  for (const cron of ["0,5 * * * *", "0-5 * * * *", "0,20,50 * * 1-5", "*/45 * * * *", "*/7 8-18 * * 1-5", "0 */5 * * *", "0 9 1 */5 *"]) {
    assert.equal(cronText(cron), cron);
    assert.equal(cronText(cron, true), cron);
  }
});

test("the next run counts whole minutes, like the Scheduled row", () => {
  const now = Date.UTC(2026, 0, 5, 12, 0, 0);
  const MIN = 60_000;
  assert.equal(nextRunText(now + 30_000, now), "now");
  assert.equal(nextRunText(now + MIN + 40_000, now), "in 1 min");
  assert.equal(nextRunText(now + 25 * MIN + 50_000, now), "in 25 min");
  assert.equal(nextRunText(now + 59 * MIN + 40_000, now), "in 59 min");
  // Local noon: the time alone is for the same day, in every time zone.
  const noon = new Date(2026, 0, 5, 12, 0, 0).getTime();
  assert.match(nextRunText(noon + 60 * MIN, noon), /^at \d\d:\d\d$/);
});

test("the next run keeps its day when it is on another day, also late in the evening", () => {
  // Local times: a run tomorrow morning must never read "at 09:00", as if it were today's (already past).
  const evening = new Date(2026, 0, 5, 23, 0, 0).getTime();
  const tomorrow = new Date(2026, 0, 6, 9, 0, 0).getTime();
  assert.doesNotMatch(nextRunText(tomorrow, evening), /^at /);
  assert.match(nextRunText(tomorrow, evening), /09:00$/);
});

test("a next run in another year names its year (a yearly job)", () => {
  const now = new Date(2026, 11, 18, 10, 0, 0).getTime();
  assert.match(nextRunText(new Date(2027, 11, 17, 9, 0, 0).getTime(), now), /2027/);
  assert.doesNotMatch(nextRunText(new Date(2026, 11, 24, 9, 0, 0).getTime(), now), /2026/);
  assert.match(nextRunText(new Date(2027, 0, 5, 9, 0, 0).getTime(), now), /2027/);
});

test("the day of the month is written the language's own way", () => {
  const cases: [Lang, [string, string][]][] = [
    ["es", [["0 9 1 * *", "Cada mes el 1 a las 9:00"], ["0 9 22 */3 *", "Cada 3 meses el 22 a las 9:00"], ["0 9 5 * *", "Cada mes el 5 a las 9:00"]]],
    ["de", [["0 9 1 * *", "Monatlich am 1. um 9:00"], ["0 9 22 * *", "Monatlich am 22. um 9:00"]]],
    ["fr", [["0 9 1 * *", "Tous les mois le 1er à 9:00"], ["0 9 21 * *", "Tous les mois le 21 à 9:00"]]],
  ];
  try {
    for (const [lang, rows] of cases) {
      setLang(lang);
      for (const [cron, text] of rows) assert.equal(cronText(cron), text, `${lang} ${cron}`);
    }
  } finally {
    setLang("en");
  }
  assert.equal(cronText("0 9 1 * *"), "Monthly on the 1st at 9:00");
  assert.equal(cronText("0 9 11 * *"), "Monthly on the 11th at 9:00");
  assert.equal(cronText("0 9 23 * *"), "Monthly on the 23rd at 9:00");
});
