// The Inbox's calendar pane (docs/inbox.md "Calendar"): 0 in the Inbox list shows the person's agenda for a day on the
// right, from every Google account the Inbox reads (GET /api/inbox/calendar, server/inboxcalendar.ts), labelled by
// account; ← / → (and the arrow buttons) step a day, T goes back to today. Read only. Below a narrow width the pane
// leaves the row and opens over the list instead (InboxPage.tsx decides; css/inbox-calendar.css). The rules are in
// inboxcalendar.ts.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { api } from "./api.ts";
import { I } from "./icons.tsx";
import { Button, CloseX, IconButton, Shimmer } from "./ui.tsx";
import { InboxCalendarSkeleton } from "./skeletons.tsx";
import { avatarHue } from "./inbox-rules.ts";
import { dayOf, dayRange, nowIndex, relativeDay, shiftDay as shift, type Agenda, type CalEvent, type JoinKind } from "./inboxcalendar.ts";
import { getLang, langLocale, useT } from "./i18n.ts";

/** The browser's own time zone: the day's bounds and the times are in it. */
export const localZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

// A day read stays here a while, so ← → back and forth shows at once (the service keeps it 5 minutes too).
const kept = new Map<string, { at: number; v: Agenda }>();
const KEEP_MS = 2 * 60_000;

const JOIN: Record<JoinKind, string> = { meet: "Google Meet", zoom: "Zoom", teams: "Teams", webex: "Webex", other: "" };

export function CalendarPane({ day, setDay, now, full, onClose, onChannels }: { day: string; setDay: (d: string) => void; now: number; full: boolean; onClose: () => void; onChannels: () => void }) {
  const tr = useT();
  const tz = localZone();
  const key = `${tz}|${day}`;
  const dayRef = useRef(day);
  dayRef.current = day;
  const [data, setData] = useState<Agenda | null>(() => kept.get(key)?.v ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The newest request owns the data, the cache and the spinner: a slow first read must not overwrite a Refresh
  // (the same day too, which the day check alone did not tell apart).
  const seq = useRef(0);
  const load = (fresh = false) => {
    const reqDay = day;
    const id = ++seq.current;
    const newest = () => id === seq.current;
    setBusy(true);
    setError(null);
    api.inboxCalendar(reqDay, tz, fresh).then(
      (v) => {
        if (!newest()) return;
        kept.set(`${v.tz}|${v.day}`, { at: Date.now(), v });
        if (v.day === dayRef.current) setData(v);
      },
      (e) => { if (newest() && reqDay === dayRef.current) setError((e as Error).message); },
    ).finally(() => { if (newest() && reqDay === dayRef.current) setBusy(false); });
  };
  useEffect(() => {
    const k = kept.get(key);
    setData(k?.v ?? null);
    // A cached day shows only its own state.
    setError(null);
    setBusy(false);
    if (!k || Date.now() - k.at > KEEP_MS) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const locale = langLocale(getLang());
  const today = dayOf(now, tz);
  const range = dayRange(day, tz);
  const noon = (range[0] + range[1]) / 2;
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: tz }).format(noon);
  const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", timeZone: tz }).format(noon);
  const short = new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", timeZone: tz }).format(noon);
  const hm = (t: number) => new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", timeZone: tz }).format(t);
  const rel = relativeDay(day, today);

  const events = data?.events ?? [];
  const many = (data?.accounts.length ?? 0) > 1;
  const allDay = events.filter((e) => e.allDay);
  const timed = events.filter((e) => !e.allDay);
  const nowAt = nowIndex(timed, range, now);

  const open = (e: CalEvent) => e.url && window.open(e.url, "_blank", "noopener");
  const acct = (e: CalEvent) => (many ? <span className="ib-cal-acct" style={{ "--hue": avatarHue(e.account) } as CSSProperties}>{e.account}</span> : null);

  const row = (e: CalEvent) => {
    const past = e.end <= now;
    const since = Math.max(e.start, range[0]);
    const until = Math.min(e.end, range[1]);
    return (
      <div key={e.id} role="listitem" className={`ib-cal-ev ${past ? "past" : ""} ${e.declined ? "declined" : ""} ${e.tentative ? "tentative" : ""} ${e.start <= now && now < e.end ? "live" : ""}`} style={{ "--hue": avatarHue(e.account) } as CSSProperties} onClick={() => open(e)} data-tip={e.url ? tr("Open in Google Calendar") : undefined}>
        <span className="ib-cal-time">
          <span>{since > e.start ? "…" : hm(since)}</span>
          <span className="muted">{until < e.end ? "…" : hm(until)}</span>
        </span>
        <span className="ib-cal-main">
          <span className="ib-cal-name">{e.title || tr("(No title)")}</span>
          {(e.location || many) && (
            <span className="ib-cal-meta">
              {e.location && <span className="ib-cal-loc">{e.location}</span>}
              {acct(e)}
            </span>
          )}
        </span>
        {e.join && !past && (
          <Button size="sm" variant={e.start - now < 15 * 60_000 ? "primary" : "outline"} className="ib-cal-join" tip={JOIN[e.join.kind] ? tr("Join on {service}", { service: JOIN[e.join.kind] }) : tr("Join the meeting")} onClick={(x) => (x.stopPropagation(), window.open(e.join!.url, "_blank", "noopener"))}>
            {tr("Join")}
          </Button>
        )}
      </div>
    );
  };

  const body = () => {
    if (error) return <p className="ib-cal-note ib-sync-err">{error}</p>;
    if (!data) return <InboxCalendarSkeleton rows={4} label={tr("Loading…")} />;
    if (!data.accounts.length)
      return (
        <div className="ib-cal-empty">
          <I.calendar />
          <p>{tr("Add a Google account as a mail channel to see its calendar here.")}</p>
          <Button size="sm" onClick={onChannels}>
            {tr("Channels and style")}
          </Button>
        </div>
      );
    return (
      <>
        {data.accounts.filter((a) => !a.ok).map((a) => (
          <p key={a.source} className="ib-cal-note ib-sync-err">
            {tr("Could not read the calendar of {account}: {error}", { account: a.account, error: a.error ?? "" })}
          </p>
        ))}
        {allDay.length > 0 && (
          <div className="ib-cal-allday" role="list" aria-label={tr("All day")}>
            {allDay.map((e) => (
              <div key={e.id} role="listitem" className={`ib-cal-chip ${e.declined ? "declined" : ""}`} style={{ "--hue": avatarHue(e.account) } as CSSProperties} onClick={() => open(e)}>
                <span className="ib-cal-name">{e.title || tr("(No title)")}</span>
                {acct(e)}
              </div>
            ))}
          </div>
        )}
        {!events.length && data.accounts.some((a) => a.ok) && <p className="ib-cal-note muted">{tr("Nothing on the calendar.")}</p>}
        {timed.length > 0 && (
          <div className="ib-cal-list" role="list" aria-label={tr("Events")}>
            {timed.map((e, i) => (
              <div key={e.id} className="ib-cal-slot">
                {i === nowAt && <NowLine at={hm(now)} />}
                {row(e)}
              </div>
            ))}
            {nowAt === timed.length && <NowLine at={hm(now)} />}
          </div>
        )}
        {many && (
          <p className="ib-cal-foot muted">
            {data.accounts.filter((a) => a.ok).map((a) => (
              <span key={a.source} className="ib-cal-acct" style={{ "--hue": avatarHue(a.account) } as CSSProperties}>
                {a.account}
              </span>
            ))}
          </p>
        )}
      </>
    );
  };

  return (
    <aside className={`ib-cal ${full ? "full" : ""}`} aria-label={tr("Calendar")}>
      <header className="ib-cal-head">
        <div className="ib-cal-day">
          <strong>{rel ? tr(rel) : weekday}</strong>
          <span className="muted">{rel ? short : date}</span>
        </div>
        <span className="ib-sp" />
        {busy && data && <Shimmer className="muted">{tr("Loading…")}</Shimmer>}
        {day !== today && (
          <Button size="sm" variant="ghost" tip={tr("Back to today · T")} onClick={() => setDay(today)}>
            {tr("Today")}
          </Button>
        )}
        <IconButton size="sm" label={tr("Previous day")} tip={tr("Previous day · ←")} onClick={() => setDay(shift(day, -1))}>
          <I.back />
        </IconButton>
        <IconButton size="sm" label={tr("Next day")} tip={tr("Next day · →")} onClick={() => setDay(shift(day, 1))}>
          <I.forward />
        </IconButton>
        <IconButton size="sm" label={tr("Read the calendar again")} tip={tr("Read the calendar again")} onClick={() => load(true)}>
          <I.refresh />
        </IconButton>
        <CloseX label={tr("Close the calendar")} tip={tr("Close the calendar · 0")} onClick={onClose} />
      </header>
      <div className="ib-cal-body">{body()}</div>
    </aside>
  );
}

function NowLine({ at }: { at: string }) {
  return (
    <div className="ib-cal-now" aria-hidden>
      <span>{at}</span>
    </div>
  );
}

