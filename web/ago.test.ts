import assert from "node:assert/strict";
import { test } from "node:test";
import { agoShort, agoText, dayAndTime, dayMonth, resetDay } from "./ago.ts";

const SEC = 1000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);

test("agoText default: just now and future timestamps", () => {
  assert.equal(agoText(NOW, NOW), "just now");
  assert.equal(agoText(NOW - 29_999, NOW), "just now");
  assert.equal(agoText(NOW + 5 * MIN, NOW), "just now");
  assert.equal(agoText(NOW + 2 * DAY, NOW), "just now");
});

test("agoText default: minutes, hours, days and rounding boundaries", () => {
  assert.equal(agoText(NOW - 30_000, NOW), "1 min ago");
  assert.equal(agoText(NOW - 5 * MIN, NOW), "5 min ago");
  assert.equal(agoText(NOW - (59 * MIN + 29_999), NOW), "59 min ago");
  assert.equal(agoText(NOW - (59 * MIN + 30_000), NOW), "1 h ago");
  assert.equal(agoText(NOW - 90 * MIN, NOW), "2 h ago");
  assert.equal(agoText(NOW - 24 * HOUR, NOW), "24 h ago");
  assert.equal(agoText(NOW - (47 * HOUR + 29 * MIN), NOW), "47 h ago");
  // Rounded to 48 h: that is 2 days.
  assert.equal(agoText(NOW - (48 * HOUR - MIN), NOW), "2 days ago");
  assert.equal(agoText(NOW - 48 * HOUR, NOW), "2 days ago");
  assert.equal(agoText(NOW - 72 * HOUR, NOW), "3 days ago");
  assert.equal(agoText(NOW - 10 * DAY, NOW), "10 days ago");
});

test("agoText seconds: now, seconds, minutes, hours and future clamping", () => {
  assert.equal(agoText(NOW, NOW, { seconds: true }), "now");
  assert.equal(agoText(NOW - 4_499, NOW, { seconds: true }), "now");
  assert.equal(agoText(NOW + 10 * SEC, NOW, { seconds: true }), "now");
  assert.equal(agoText(NOW - 4_500, NOW, { seconds: true }), "5 s ago");
  assert.equal(agoText(NOW - 12 * SEC, NOW, { seconds: true }), "12 s ago");
  assert.equal(agoText(NOW - 59_499, NOW, { seconds: true }), "59 s ago");
  assert.equal(agoText(NOW - 59_500, NOW, { seconds: true }), "1 min ago");
  assert.equal(agoText(NOW - 3 * MIN, NOW, { seconds: true }), "3 min ago");
  assert.equal(agoText(NOW - 3569 * SEC, NOW, { seconds: true }), "59 min ago");
  // Rounded to 60 min: that is an hour.
  assert.equal(agoText(NOW - 3599 * SEC, NOW, { seconds: true }), "1 h ago");
  assert.equal(agoText(NOW - 3600 * SEC, NOW, { seconds: true }), "1 h ago");
  assert.equal(agoText(NOW - 2 * HOUR, NOW, { seconds: true }), "2 h ago");
  assert.equal(agoText(NOW - 72 * HOUR, NOW, { seconds: true }), "72 h ago");
});

test("agoText date: just now, minutes, hours and locale-date fallback at >= 24h", () => {
  assert.equal(agoText(NOW, NOW, { date: true }), "just now");
  assert.equal(agoText(NOW - 59_499, NOW, { date: true }), "just now");
  assert.equal(agoText(NOW + 10 * MIN, NOW, { date: true }), "just now");
  assert.equal(agoText(NOW - 59_500, NOW, { date: true }), "1 min ago");
  assert.equal(agoText(NOW - 3 * MIN, NOW, { date: true }), "3 min ago");
  assert.equal(agoText(NOW - 3599 * SEC, NOW, { date: true }), "1 h ago");
  assert.equal(agoText(NOW - 3600 * SEC, NOW, { date: true }), "1 h ago");
  assert.equal(agoText(NOW - 23 * HOUR, NOW, { date: true }), "23 h ago");
  // Rounded to 24 h: the date, as for a day ago.
  const almostADay = NOW - 86_399 * SEC;
  assert.equal(agoText(almostADay, NOW, { date: true }), new Date(almostADay).toLocaleDateString(undefined, { day: "numeric", month: "short" }));

  const oneDayAgo = NOW - DAY;
  assert.equal(agoText(oneDayAgo, NOW, { date: true }), new Date(oneDayAgo).toLocaleDateString(undefined, { day: "numeric", month: "short" }));
  const tenDaysAgo = NOW - 10 * DAY;
  assert.equal(agoText(tenDaysAgo, NOW, { date: true }), new Date(tenDaysAgo).toLocaleDateString(undefined, { day: "numeric", month: "short" }));
});

test("agoText follows the UI language", async () => {
  const { setLang } = await import("./i18n.ts");
  setLang("de");
  try {
    assert.equal(agoText(NOW, NOW), "gerade eben");
    assert.equal(agoText(NOW - 5 * MIN, NOW), "vor 5 Min.");
    assert.equal(agoText(NOW - 3 * DAY, NOW), "vor 3 Tagen");
    assert.equal(agoText(NOW - 12 * SEC, NOW, { seconds: true }), "vor 12 s");
    // The compact form of the chat and the list rows is translated too.
    assert.equal(agoShort(NOW - 5 * MIN, NOW), "5 Min.");
    assert.equal(agoShort(NOW - 21 * DAY, NOW), "3 Wo.");
  } finally {
    setLang("en");
  }
});

test("agoText date: a day of another year shows its year", () => {
  const jan2026 = Date.UTC(2026, 0, 5, 12);
  const jan2027 = Date.UTC(2027, 0, 3, 12);
  assert.equal(agoText(jan2026, jan2027, { date: true }), new Date(jan2026).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }));
  // The same year keeps the short date.
  assert.equal(agoText(NOW - 10 * DAY, NOW, { date: true }), new Date(NOW - 10 * DAY).toLocaleDateString(undefined, { day: "numeric", month: "short" }));
});

test("dayMonth: a day of this year without its year, another year's with it", () => {
  // Noon on this computer's clock: dayMonth reads local days, and noon UTC is already the next day east of UTC+12.
  const noon = (y: number, m: number, d: number) => new Date(y, m, d, 12).getTime();
  assert.equal(dayMonth(noon(2026, 10, 21), noon(2026, 11, 18), "en-GB"), "21 Nov");
  assert.equal(dayMonth(noon(2025, 11, 20), noon(2026, 11, 18), "en-GB"), "20 Dec 2025");
  assert.equal(dayMonth(noon(2027, 0, 5), noon(2026, 11, 18), "en-GB"), "5 Jan 2027");
  assert.equal(dayMonth(noon(2026, 11, 31), noon(2027, 0, 1), "en-GB"), "31 Dec 2026");
});

test("dayAndTime: a pause of 7 days names its day, not only the weekday it shares with today", () => {
  const now = new Date(2026, 11, 18, 15, 0).getTime(); // a Friday
  const until = now + 7 * 24 * 3_600_000;
  const text = dayAndTime(until, "en-GB");
  assert.match(text, /25 Dec/);
  assert.match(text, /15:00/);
});

test("resetDay: a weekday only for a limit that resets within six days, else its date", () => {
  const now = new Date(2026, 11, 3, 9, 0).getTime(); // a Thursday
  assert.match(resetDay(new Date(2026, 11, 7, 9, 0).getTime(), now, "en-GB"), /^Mon.* 0?9:00$/);
  assert.equal(resetDay(new Date(2026, 11, 10, 8, 0).getTime(), now, "en-GB"), "10 Dec");
  assert.equal(resetDay(new Date(2027, 0, 1).getTime(), now, "en-GB"), "1 Jan 2027");
});

test("agoShort: now, minutes, hours, days, weeks, months, years", () => {
  assert.equal(agoShort(NOW, NOW), "now");
  assert.equal(agoShort(NOW + 5 * MIN, NOW), "now");
  assert.equal(agoShort(NOW - 59_999, NOW), "now");
  assert.equal(agoShort(NOW - 5 * MIN, NOW), "5m");
  assert.equal(agoShort(NOW - 5 * HOUR, NOW), "5h");
  assert.equal(agoShort(NOW - 5 * DAY, NOW), "5d");
  assert.equal(agoShort(NOW - 21 * DAY, NOW), "3w");
  assert.equal(agoShort(NOW - 90 * DAY, NOW), "3mo");
  assert.equal(agoShort(NOW - 800 * DAY, NOW), "2y");
});
