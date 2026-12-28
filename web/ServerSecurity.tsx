// Settings › Maintenance › Server security (docs/server-security.md): the three choices with the no-guarantee note,
// the last scan, updates on the safety delay, what root did, and the settings. The same block is on the phones'
// Server page (ios/Dreamshift/ServerView.swift, android ServerPage.kt). Admins of a server only; the API answers 403 else.
import { useCallback, useEffect, useState } from "react";
import { api, type GuardMode, type ServerSecurityState } from "./api.ts";
import { useT } from "./i18n.ts";
import { SetGroup, SetRow, SetSwitch } from "./Settings.tsx";
import { Badge, Button, Segmented, Select, SetRowsSkeleton } from "./ui.tsx";
import { ago } from "./md.tsx";
import { dayAndTime } from "./ago.ts";
import { Input } from "./components/ui/input.tsx";

export const MODE_LABEL: Record<GuardMode, string> = {
  full: "Dreamshift takes care of it (recommended)",
  basic: "Base layer only",
  off: "I'll take care of it myself",
};
const STATE_LABEL: Record<GuardMode, string> = { full: "Dreamshift takes care of it", basic: "Base layer only", off: "Off" };
export const NO_GUARANTEE = "No guarantee: Server Security lowers the risk, it does not make a server secure. You stay responsible for your server.";

/** The scan in one line ("checked 12 min ago · 2 need action · 14 to watch"). Pure. */
export function scanLine(s: NonNullable<ServerSecurityState["guard"]>["scan"], tr: (k: string, v?: Record<string, string | number>) => string): string {
  if (!s) return tr("No scan yet: the first runs within the hour");
  const parts = [tr("checked {t} ago", { t: ago(s.at) })];
  parts.push(s.counts.act ? tr(s.counts.act === 1 ? "{n} needs action" : "{n} need action", { n: s.counts.act }) : tr("nothing needs action"));
  if (s.counts.watch) parts.push(tr("{n} to watch", { n: s.counts.watch }));
  return parts.join(" · ");
}

/** A long path keeps its end ("…/bin/headscale"). Pure. */
export const shortWhere = (s: string, max = 40) => (s.length > max ? `…${s.slice(-(max - 1))}` : s);

export function ServerSecurity({ openTask }: { openTask: (id: string) => void }) {
  const tr = useT();
  const [s, setS] = useState<ServerSecurityState | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [rebootWindow, setRebootWindow] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const load = useCallback(() => api.serverSecurity().then((next) => {
    setS(next);
    setLoadError("");
  }).catch((error: Error) => setLoadError(error.message)), []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 60_000);
    return () => clearInterval(t);
  }, [load]);
  const save = (patch: Parameters<typeof api.serverSecuritySettings>[0]) => {
    setBusy(true);
    setErr("");
    api
      .serverSecuritySettings(patch)
      .then((next) => { setS(next); setRebootWindow(null); })
      .catch((e: Error) => setErr(e.message))
      .finally(() => setBusy(false));
  };
  const g = s?.guard;
  if (!s || loadError) {
    return (
      <SetGroup title={tr("Server security")}>
        {loadError ? <SetRow label={tr("Server security")} status={loadError}><Button size="sm" onClick={() => void load()}>{tr("Try again")}</Button></SetRow> : <SetRowsSkeleton rows={2} label={tr("Loading…")} />}
      </SetGroup>
    );
  }
  if (!g) return null;
  if (!g.installed) {
    return (
      <SetGroup title={tr("Server security")}>
        <SetRow label={tr("Not set up yet")}>{tr("Comes with the next server update")}</SetRow>
      </SetGroup>
    );
  }
  const { bot, settings: st } = g;
  const paused = st.pausedUntil > Date.now();
  const act = g.scan?.findings.filter((f) => f.level === "act") ?? [];
  return (
    <SetGroup title={tr("Server security")} foot={<span>{tr(NO_GUARANTEE)}</span>}>
      <SetRow label={tr("This server")}>
        <Badge tone={st.mode === "off" ? "neutral" : paused ? "warn" : "ok"}>{paused ? tr("Paused until {time}", { time: dayAndTime(st.pausedUntil) }) : tr(STATE_LABEL[st.mode])}</Badge>
      </SetRow>
      <SetRow label={tr("Who takes care of it")} status={err ? <span className="bad">{err}</span> : undefined} tip={tr("Base layer: firewall and SSH rules, security updates, other updates after a safety delay, reboots only at night, an hourly scan. With Dreamshift taking care of it, a Server Security bot also fixes what matters. It never gets root")}>
        <Select ariaLabel={tr("Who takes care of it")} value={st.mode} onChange={(mode) => !busy && save({ mode: mode as GuardMode })} options={Object.entries(MODE_LABEL).map(([value, label]) => ({ value, label: tr(label), short: tr(STATE_LABEL[value as GuardMode]) }))} />
      </SetRow>
      {st.mode !== "off" && (
        <>
          <SetRow label={tr("Last scan")} tip={g.scan?.errors.length ? g.scan.errors.join("\n") : undefined}>
            {g.scan?.stale && <Badge tone="warn">{tr("Scan is late")}</Badge>}
            {g.scan && !g.scan.ok && <Badge tone="bad">{tr("Scan had errors")}</Badge>}
            <span>{scanLine(g.scan, tr)}</span>
          </SetRow>
          {act.slice(0, 10).map((f) => (
            <SetRow key={f.id} label={<code>{f.pkg}</code>} sub={f.why} tip={f.cves.slice(0, 8).join(", ")}>
              {f.kev.length > 0 && <Badge tone="bad">{tr("known exploited")}</Badge>}
              <Badge tone="warn">{f.severity}</Badge>
              <span className="muted" title={f.target}>{shortWhere(f.kind === "image" ? (f.images?.join(", ") ?? f.image ?? f.target) : f.target)}</span>
            </SetRow>
          ))}
          {g.updates && g.updates.waiting.length > 0 && (
            <SetRow label={tr("Safety delay")} tip={g.updates.waiting.map((u) => `${u.pkg} ${u.to}`).join("\n")}>
              {tr(g.updates.waiting.length === 1 ? "{n} update waits" : "{n} updates wait", { n: g.updates.waiting.length })}
              <span className="muted">
                {" "}
                · {g.updates.waiting.slice(0, 3).map((u) => u.pkg).join(", ")}
              </span>
            </SetRow>
          )}
          {g.actions.slice(0, 5).map((a) => (
            <SetRow key={a.id} label={<span className="muted">{ago(a.at)}</span>} sub={a.reason}>
              <Badge tone={a.ok ? "ok" : "neutral"}>{a.ok ? tr("done") : tr("refused")}</Badge>
              <span>{a.message}</span>
            </SetRow>
          ))}
          <SetRow label={tr("Safety delay for updates")} tip={tr("Ubuntu's security updates go in at once. Everything else waits this long after it first shows up")}>
            <Segmented<"1" | "3" | "7"> label={tr("Safety delay for updates")} value={String(st.delayDays) as "1" | "3" | "7"} onChange={(d) => !busy && save({ delayDays: Number(d) as 1 | 3 | 7 })} options={(["1", "3", "7"] as const).map((d) => ({ value: d, label: tr(d === "1" ? "1 day" : "{n} days", { n: d }) }))} />
          </SetRow>
          <SetSwitch label={tr("Act at once on known exploited vulnerabilities the internet reaches")} on={st.emergency} disabled={busy} onChange={(on) => save({ emergency: on })} />
          <SetRow label={tr("Reboot window")} tip={tr("Reboots only in this window, when no chat works and nobody is logged in")}>
            {rebootWindow === null ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setRebootWindow(st.rebootWindow)}>{st.rebootWindow}</Button>
            ) : (
              <>
                <Input aria-label={tr("Reboot window")} size={11} value={rebootWindow} onChange={(e) => setRebootWindow(e.target.value)} />
                <Button size="sm" disabled={busy} onClick={() => save({ rebootWindow })}>{tr("Save")}</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRebootWindow(null)}>{tr("Cancel")}</Button>
              </>
            )}
          </SetRow>
          <SetRow label={paused ? tr("Resume") : tr("Pause")} tip={tr("While paused: no reboots and no actions; the scan still runs")}>
            {paused ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => save({ pauseHours: 0 })}>{tr("Resume")}</Button>
            ) : (
              <>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => save({ pauseHours: 24 })}>{tr("Pause for 24 hours")}</Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => save({ pauseHours: 168 })}>{tr("Pause for 7 days")}</Button>
              </>
            )}
          </SetRow>
          {bot && <SetRow label={tr("Open the Server Security bot")}><Button variant="ghost" size="sm" onClick={() => openTask(bot.taskId)}>{tr("Open")}</Button></SetRow>}
        </>
      )}
    </SetGroup>
  );
}
