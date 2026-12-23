// The calendar pane's rules (web/inboxcalendar.ts): day bounds in the person's zone (summer-time switches too), the
// meeting link, one event's shape, the merge and sort of several accounts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayOf, dayRange, joinKind, joinLink, mergeAgenda, nowIndex, onDay, parseDay, relativeDay, shiftDay, toEvent, zoneOf, type CalEvent } from './inboxcalendar.ts';

const H = 3_600_000;

test('dayRange: midnight to midnight in the zone, 23 and 25 hours on the summer-time switches', () => {
  const [a, b] = dayRange('2026-12-11', 'Europe/Berlin');
  assert.equal(new Date(a).toISOString(), '2026-12-10T23:00:00.000Z');
  assert.equal(b - a, 24 * H);
  const [c, d] = dayRange('2026-03-29', 'Europe/Berlin');
  assert.equal(new Date(c).toISOString(), '2026-03-28T23:00:00.000Z');
  assert.equal(d - c, 23 * H);
  const [e, f] = dayRange('2026-10-25', 'Europe/Berlin');
  assert.equal(f - e, 25 * H);
  const [g] = dayRange('2026-07-01', 'America/New_York');
  assert.equal(new Date(g).toISOString(), '2026-07-01T04:00:00.000Z');
  assert.deepEqual(dayRange('2026-12-11', 'UTC'), [Date.UTC(2026, 11, 11), Date.UTC(2026, 11, 12)]);
});

test('dayRange: where the clocks jump at midnight the day starts at the jump (Chile, Cuba, the Azores)', () => {
  // On 2026-09-06 Chile goes from 00:00 to 01:00: that day has no midnight and is 23 hours long, the day before 24.
  const [a, b] = dayRange('2026-09-05', 'America/Santiago');
  const [c, d] = dayRange('2026-09-06', 'America/Santiago');
  assert.equal(b, c);
  assert.equal(b - a, 24 * H);
  assert.equal(d - c, 23 * H);
  assert.equal(dayOf(c, 'America/Santiago'), '2026-09-06');
  assert.equal(dayOf(c - 60_000, 'America/Santiago'), '2026-09-05');
});

test('dayOf, shiftDay, parseDay, zoneOf', () => {
  // 23:30 UTC on the 10th is already the 11th in Berlin.
  assert.equal(dayOf(Date.UTC(2026, 11, 10, 23, 30), 'Europe/Berlin'), '2026-12-11');
  assert.equal(dayOf(Date.UTC(2026, 11, 10, 23, 30), 'UTC'), '2026-12-10');
  assert.equal(shiftDay('2026-12-31', 1), '2027-01-01');
  assert.equal(shiftDay('2026-03-01', -1), '2026-02-28');
  assert.equal(parseDay('2026-02-30'), null);
  assert.equal(parseDay('2026-2-3'), null);
  assert.equal(parseDay('2026-12-11'), '2026-12-11');
  assert.equal(zoneOf('Nowhere/City'), 'UTC');
  assert.equal(zoneOf(undefined), 'UTC');
  assert.equal(zoneOf('Europe/Berlin'), 'Europe/Berlin');
});

test('relativeDay: Tomorrow and Yesterday follow the calendar arrows across a 23-hour day', () => {
  const saturday = dayOf(Date.parse('2026-03-28T23:30:00+01:00'), 'Europe/Zurich');
  const monday = dayOf(Date.parse('2026-03-30T00:30:00+02:00'), 'Europe/Zurich');
  assert.equal(relativeDay('2026-03-29', saturday), 'Tomorrow');
  assert.equal(relativeDay(monday, saturday), null);
  assert.equal(relativeDay('2026-03-29', monday), 'Yesterday');
  assert.equal(relativeDay(saturday, monday), null);
});

test('relativeDay: the days either side of a 25-hour Sunday still get their labels', () => {
  const sunday = dayOf(Date.parse('2026-10-25T00:30:00+02:00'), 'Europe/Zurich');
  assert.equal(relativeDay('2026-10-24', sunday), 'Yesterday');
  assert.equal(relativeDay('2026-10-25', sunday), 'Today');
  assert.equal(relativeDay('2026-10-26', sunday), 'Tomorrow');
});

test('joinLink: Meet, a conference add-on, then a Zoom, Teams or Webex link in the location or description', () => {
  assert.deepEqual(joinLink({ hangoutLink: 'https://meet.google.com/abc-defg-hij' }), { url: 'https://meet.google.com/abc-defg-hij', kind: 'meet' });
  assert.deepEqual(joinLink({ video: ['https://us02web.zoom.us/j/123456?pwd=x'] }), { url: 'https://us02web.zoom.us/j/123456?pwd=x', kind: 'zoom' });
  assert.deepEqual(joinLink({ location: 'Room 4 / https://teams.microsoft.com/l/meetup-join/19%3ameeting_x.' }), { url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_x', kind: 'teams' });
  assert.deepEqual(joinLink({ urls: ['https://example.com/agenda', 'https://acme.webex.com/meet/jane'] }), { url: 'https://acme.webex.com/meet/jane', kind: 'webex' });
  // Plain web pages and http links are no meeting.
  assert.equal(joinLink({ location: 'https://example.com/office', urls: ['http://zoom.us/j/1'] }), undefined);
  assert.equal(joinLink({ hangoutLink: 'javascript:alert(1)' }), undefined);
  assert.equal(joinKind('https://zoom.us/my/jane'), 'zoom');
  assert.equal(joinKind('https://teams.live.com/meet/9876'), 'teams');
  assert.equal(joinKind('https://example.com'), null);
});

test('joinLink: Chinese punctuation and the text after it stay outside the meeting link', () => {
  const meet = 'https://meet.google.com/abc-defg-hij';
  const zoom = 'https://us02web.zoom.us/j/123456?pwd=a%2Bb&lang=zh';
  assert.equal(joinLink({ location: `线上会议（${meet}）` })?.url, meet);
  assert.equal(joinLink({ urls: [`${meet}。`] })?.url, meet);
  assert.equal(joinLink({ location: `请加入：${zoom}，稍后开始` })?.url, zoom);
  assert.equal(joinLink({ urls: [`${meet}（备用）`] })?.url, meet);
});

test('joinLink: Amharic punctuation after a meeting link stays outside it', () => {
  const meet = 'https://meet.google.com/abc-defg-hij';
  assert.equal(joinLink({ location: `ስብሰባ ${meet}።` })?.url, meet);
});

test('joinLink: Hindi, Urdu and Arabic punctuation after a meeting link stays outside it', () => {
  const meet = 'https://meet.google.com/abc-defg-hij';
  for (const mark of ['\u0964', '\u0965', '\u06d4', '\u060c', '\u061b', '\u061f']) {
    assert.equal(joinLink({ location: `मीटिंग ${meet}${mark}` })?.url, meet);
    assert.equal(joinLink({ urls: [`${meet}${mark}`] })?.url, meet);
  }
});

test('joinLink: accept mixed-case HTTPS in locations and descriptions without changing the URL', () => {
  const url = 'HTTPS://us02web.zoom.us/j/123456789?pwd=AbC';
  assert.deepEqual(joinLink({ location: `Room 2: ${url}.` }), { url, kind: 'zoom' });
  const meet = 'HtTpS://meet.google.com/abc-defg-hij';
  assert.deepEqual(joinLink({ urls: [meet] }), { url: meet, kind: 'meet' });
  assert.equal(joinLink({ location: 'HTTP://zoom.us/j/123456789' }), undefined);
});

test('joinLink: a link in the description that ends a sentence opens without the full stop or comma after it', () => {
  // The kit passes the description's links on as they stand in the text (kit/lib/inboxsync.mjs urlsOf).
  assert.deepEqual(joinLink({ urls: ['https://meet.google.com/abc-defg-hij,'] }), { url: 'https://meet.google.com/abc-defg-hij', kind: 'meet' });
  assert.deepEqual(joinLink({ urls: ['https://us02web.zoom.us/j/123456789.'] }), { url: 'https://us02web.zoom.us/j/123456789', kind: 'zoom' });
  assert.deepEqual(joinLink({ urls: ['https://example.com/agenda.', 'https://teams.microsoft.com/meet/9876?p=abc;'] }), { url: 'https://teams.microsoft.com/meet/9876?p=abc', kind: 'teams' });
});

test('toEvent: timed and all-day events, cancelled left out, a location that is only the link dropped', () => {
  const tz = 'Europe/Berlin';
  const t = toEvent({ id: 'e1', summary: 'Standup', start: { dateTime: '2026-12-11T09:00:00+01:00' }, end: { dateTime: '2026-12-11T09:15:00+01:00' }, location: 'https://meet.google.com/abc-defg-hij', hangoutLink: 'https://meet.google.com/abc-defg-hij', htmlLink: 'https://www.google.com/calendar/event?eid=x', self: 'tentative' }, 's1', 'me@example.com', tz)!;
  assert.equal(t.id, 's1:e1');
  assert.equal(t.start, Date.UTC(2026, 11, 11, 8));
  assert.equal(t.end - t.start, 15 * 60_000);
  assert.equal(t.location, undefined);
  assert.equal(t.join?.kind, 'meet');
  assert.equal(t.url, 'https://www.google.com/calendar/event?eid=x');
  assert.equal(t.tentative, true);
  // The title is cut at 300: a whole emoji, never half of one.
  const long = toEvent({ id: 'e3', summary: `${'s'.repeat(299)}📅tail`, start: { dateTime: '2026-12-11T09:00:00+01:00' }, end: { dateTime: '2026-12-11T09:15:00+01:00' } }, 's1', 'me@example.com', tz)!;
  assert.equal(long.title, 's'.repeat(299));
  const d = toEvent({ id: 'e2', summary: 'Holiday', start: { date: '2026-12-11' }, end: { date: '2026-12-12' } }, 's1', 'me', tz)!;
  assert.equal(d.allDay, true);
  assert.deepEqual([d.start, d.end], dayRange('2026-12-11', tz));
  assert.equal(toEvent({ id: 'e3', status: 'cancelled', start: { dateTime: '2026-12-11T09:00:00Z' } }, 's1', 'me', tz), null);
  assert.equal(toEvent({ id: 'e4', start: {} }, 's1', 'me', tz), null);
  // A link that is not Google Calendar's own is not kept as the event's page.
  assert.equal(toEvent({ id: 'e5', start: { dateTime: '2026-12-11T09:00:00Z' }, htmlLink: 'https://evil.example/x' }, 's1', 'me', tz)!.url, undefined);
  assert.equal(toEvent({ id: 'e6', start: { dateTime: '2026-12-11T09:00:00Z' }, self: 'declined' }, 's1', 'me', tz)!.declined, true);
});

const ev = (id: string, start: number, end: number, more: Partial<CalEvent> = {}): CalEvent => ({ id, source: 's', account: 'a', title: id, start, end, allDay: false, ...more });

test('mergeAgenda: the day only, all-day first, then by start; the same meeting in two accounts once', () => {
  const day = dayRange('2026-12-11', 'UTC');
  const at = (h: number) => day[0] + h * H;
  const work = [ev('Lunch', at(12), at(13)), ev('Review', at(9), at(10), { title: 'Review', join: { url: 'https://meet.google.com/x', kind: 'meet' } }), ev('Yesterday', at(-3), at(-2))];
  const home = [ev('Holiday', day[0], day[1], { allDay: true, source: 'h', account: 'b' }), ev('Review2', at(9), at(10), { title: 'Review', source: 'h', account: 'b', join: { url: 'https://meet.google.com/x', kind: 'meet' } }), ev('Late', at(23.5), at(25))];
  const out = mergeAgenda([work, home], day);
  assert.deepEqual(out.map((e) => e.id), ['Holiday', 'Review', 'Lunch', 'Late']);
  // Spanning midnight counts on both days; a zero-length event at its start only.
  assert.equal(onDay(ev('x', at(23), at(26)), dayRange('2026-12-12', 'UTC')), true);
  assert.equal(onDay(ev('y', day[1], day[1]), day), false);
  assert.equal(onDay(ev('z', day[0], day[0]), day), true);
});

test('mergeAgenda shows a non-declined copy when another account declined the same invite', () => {
  const day = dayRange('2026-12-11', 'UTC');
  const from = day[0] + 9 * H;
  const to = from + H;
  const declined = ev('work:review', from, to, { title: 'Review', iCalUID: 'review@example.com', declined: true });
  const current = ev('home:review', from, to, { title: 'Review', iCalUID: 'review@example.com' });
  const differentInvite = ev('work:other', from, to, { title: 'Review', iCalUID: 'other@example.com', declined: true });
  assert.deepEqual(mergeAgenda([[declined, differentInvite], [current]], day), [current, differentInvite]);
  assert.deepEqual(mergeAgenda([[current], [declined]], day), [current]);
  assert.deepEqual(mergeAgenda([[declined]], day), [declined]);
});

test('mergeAgenda keeps the Join link when only one copy of an invite has it', () => {
  const day = dayRange('2026-12-11', 'UTC');
  const plain = ev('work:a', day[0], day[0] + H, { iCalUID: 'invite' });
  const linked = { ...plain, id: 'home:a', source: 'home', join: { kind: 'meet' as const, url: 'https://meet.google.com/abc-defg-hij' } };
  for (const lists of [[[plain], [linked]], [[linked], [plain]]]) {
    assert.deepEqual(mergeAgenda(lists, day).map((e) => e.join), [linked.join]);
  }
});

test('mergeAgenda keeps the Join link when the declined copy has it', () => {
  const day = dayRange('2026-12-11', 'UTC');
  const join = { kind: 'meet' as const, url: 'https://meet.google.com/abc-defg-hij' };
  const declined = ev('work:a', day[0], day[0] + H, { iCalUID: 'invite', declined: true, join });
  const accepted = ev('home:a', day[0], day[0] + H, { iCalUID: 'invite' });
  for (const lists of [[[declined], [accepted]], [[accepted], [declined]]]) {
    const out = mergeAgenda(lists, day);
    assert.deepEqual(out.map((e) => [e.id, e.declined ?? false, e.join]), [['home:a', false, join]]);
  }
});

test('mergeAgenda keeps separate events with the same title and time in one account', () => {
  const day = dayRange('2026-12-11', 'UTC');
  const start = day[0] + 9 * H;
  const end = start + H;
  const a = ev('s:a', start, end, { title: 'Workshop' });
  const b = ev('s:b', start, end, { title: 'Workshop' });
  const mirror = ev('h:a', start, end, { title: 'Workshop', source: 'h', account: 'b' });

  assert.deepEqual(mergeAgenda([[a, b]], day).map((e) => e.id), ['s:a', 's:b']);
  assert.deepEqual(mergeAgenda([[a, b], [mirror]], day).map((e) => e.id), ['s:a', 's:b']);
  assert.equal(mergeAgenda([[mirror], [a, b]], day).length, 2);
});

test('mergeAgenda distinguishes independent invites across accounts and keeps recurring occurrences', () => {
  const day = dayRange('2026-12-11', 'UTC');
  const mk = (src: string, id: string, iCalUID: string, h: number, location: string) =>
    toEvent({ id, iCalUID, summary: 'Planning', location, start: { dateTime: new Date(day[0] + h * H).toISOString() }, end: { dateTime: new Date(day[0] + (h + 1) * H).toISOString() } }, src, src, 'UTC')!;
  const [a, b, mirror, next] = [mk('work', 'a', 'u1', 9, 'Room A'), mk('home', 'b', 'u2', 9, 'Room B'), mk('home', 'c', 'u1', 9, 'Room A'), mk('home', 'd', 'u1', 12, 'Room A')];
  for (const lists of [[[a], [b, mirror, next]], [[b, mirror, next], [a]]]) {
    assert.deepEqual(mergeAgenda(lists, day).map((e) => `${e.location}@${new Date(e.start).getUTCHours()}`).sort(), ['Room A@12', 'Room A@9', 'Room B@9']);
  }
});

test('nowIndex: the line above the first timed event that has not ended; -1 on another day', () => {
  const day = dayRange('2026-12-11', 'UTC');
  const at = (h: number) => day[0] + h * H;
  const list = [ev('a', at(9), at(10)), ev('b', at(11), at(12))];
  assert.equal(nowIndex(list, day, at(8)), 0);
  assert.equal(nowIndex(list, day, at(10.5)), 1);
  assert.equal(nowIndex(list, day, at(11.5)), 1);
  assert.equal(nowIndex(list, day, at(13)), 2);
  assert.equal(nowIndex(list, day, at(30)), -1);
});

test('toEvent retains HTTPS event links on the Calendar host', () => {
  const urlFor = (htmlLink: string) => toEvent({ id: 'event', start: { date: '2026-12-11' }, htmlLink }, 's1', 'work', 'UTC')?.url;
  const link = 'https://calendar.google.com/calendar/event?eid=sample';
  assert.equal(urlFor(link), link);
  assert.equal(urlFor(link.replace('https:', 'http:')), undefined);
  assert.equal(urlFor(link.replace('google.com/', 'google.com.example.org/')), undefined);
  assert.equal(urlFor(link.replace('/calendar/', '/other/')), undefined);
});

test('toEvent: a location cut at 300 keeps a whole emoji', () => {
  const t = toEvent({ id: 'e4', summary: 'Meet', location: `${'a'.repeat(299)}📅tail`, start: { dateTime: '2026-12-11T09:00:00+01:00' }, end: { dateTime: '2026-12-11T09:15:00+01:00' } }, 's1', 'me', 'UTC')!;
  assert.equal(t.location, 'a'.repeat(299));
});

test('mergeAgenda deduplicates untitled invitations by UID and keeps unrelated untitled events', () => {
  const day = dayRange('2026-12-11', 'UTC');
  const start = day[0] + 9 * H;
  const end = start + H;
  const invitation = { title: '', iCalUID: 'invite-1' };
  const work = [ev('work:a', start, end, invitation), ev('work:b', start, end, { title: '' })];
  const home = [
    ev('home:a', start, end, { ...invitation, source: 'home' }),
    ev('home:b', start, end, { title: '', source: 'home' }),
  ];
  assert.deepEqual(mergeAgenda([work, home], day).map((e) => e.id), ['work:a', 'work:b', 'home:b']);
});
test('dayRange assigns both occurrences of midnight to the day that starts there', () => {
  const first = Date.UTC(2021, 9, 28, 21);
  const second = Date.UTC(2021, 9, 28, 22);
  const previous = dayRange('2021-10-28', 'Asia/Amman');
  const day = dayRange('2021-10-29', 'Asia/Amman');
  assert.equal(previous[1], first);
  assert.equal(day[0], first);
  assert.equal(day[1] - day[0], 25 * H);
  for (const start of [first, second]) {
    assert.equal(onDay({ start, end: start }, previous), false);
    assert.equal(onDay({ start, end: start }, day), true);
  }
});

test('joinLink skips a Webex help article before the meeting link', () => {
  const help = 'https://help.webex.com/en-us/article/abc';
  const meeting = 'https://acme.webex.com/meet/jane';
  assert.deepEqual(joinLink({ urls: [help, meeting] }), { url: meeting, kind: 'webex' });
  assert.equal(joinLink({ location: help }), undefined);
});
