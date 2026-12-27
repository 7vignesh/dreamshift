// Settings › Load (⇧V): is this server (or computer) big enough? The service keeps one sample a minute for 35 days
// (server/loadhistory.ts); this page shows the last 1, 7 or 30 days as a chart of CPU and memory, how often each was
// at its limit, and a verdict: big enough, watch it, or upgrade (with a size that covers the busy hours).
// On a server with a paired computer, a switch shows that computer's history too (the numbers it sends every minute),
// so a person sees how busy the computer is that tasks move to (Use my computer, ⇧D).
import { useEffect, useRef, useState } from "react";
import { api, type LoadHistory } from "./api.ts";
import { SetGroup, SetTitle } from "./Settings.tsx";
import { Badge, Card, Segmented } from "./ui.tsx";
import { LoadSkeleton } from "./skeletons.tsx";
import { isTyping } from "./typing.ts";
import { getLang, langLocale, useT } from "./i18n.ts";

const DAYS = [1, 7, 30];
const loc = () => (getLang() === "en" ? "en" : langLocale());
const pct = (x: number) => `${Math.round(x * 100)} %`;

/** The time label under the chart: hours for one day, dates for more. */
const tick = (at: number, days: number) => new Date(at).toLocaleString(loc(), days <= 1 ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short" });

function Chart({ h }: { h: LoadHistory }) {
  const tr = useT();
  const b = h.buckets;
  if (b.length < 2) return <p className="muted lchart-empty">{tr("Not enough samples yet: one comes every minute.")}</p>;
  const W = 600;
  const H = 140;
  const from = h.buckets[0].at;
  const span = Math.max(1, b[b.length - 1].at - from);
  const x = (at: number) => ((at - from) / span) * W;
  const y = (v: number) => H - (Math.min(100, Math.max(0, v)) / 100) * H;
  const line = (pick: (k: LoadHistory["buckets"][number]) => number) => b.map((k, i) => `${i ? "L" : "M"}${x(k.at).toFixed(1)},${y(pick(k)).toFixed(1)}`).join(" ");
  const area = `${line((k) => k.cpu)} L${W},${H} L0,${H} Z`;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => from + f * span);
  return (
    <div className="lchart">
      {/* design-lint: allow a data chart drawn from the samples, not an icon */}
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={tr("CPU and memory over time")}>
        {[25, 50, 75].map((v) => (
          <line key={v} className="lchart-grid" x1={0} x2={W} y1={y(v)} y2={y(v)} />
        ))}
        <line className="lchart-limit" x1={0} x2={W} y1={y(90)} y2={y(90)} />
        {b.map((k) =>
          k.busy > 0 ? <rect key={k.at} className="lchart-busy" x={x(k.at) - W / b.length / 2} width={W / b.length} y={0} height={H} opacity={Math.min(1, k.busy)} /> : null,
        )}
        <path className="lchart-cpu-area" d={area} />
        <path className="lchart-cpu" d={line((k) => k.cpu)} />
        <path className="lchart-mem" d={line((k) => k.mem)} />
      </svg>
      <div className="lchart-ticks">
        {ticks.map((at) => (
          <span key={at}>{tick(at, h.days)}</span>
        ))}
      </div>
      <div className="lchart-legend">
        <span className="lchart-key cpu">{tr("CPU busy (average)")}</span>
        <span className="lchart-key mem">{tr("Memory used (peak)")}</span>
        <span className="lchart-key busy">{tr("CPU at its limit")}</span>
      </div>
    </div>
  );
}

function Verdict({ h, server, computer }: { h: LoadHistory; server: boolean; computer: boolean }) {
  const tr = useT();
  const { advice: a, stats: s } = h;
  const machine = computer ? tr("your computer") : server ? tr("this server") : tr("this computer");
  if (a.verdict === "collecting")
    return (
      <div className="lverdict">
        <Badge>{tr("Collecting")}</Badge>
        <span>{tr("Dreamshift needs 6 hours of samples before it judges {machine} ({n} min so far).", { machine, n: s.minutes })}</span>
      </div>
    );
  const head = a.verdict === "upgrade" ? tr("Upgrade recommended") : a.verdict === "watch" ? tr("Watch it") : tr("Big enough");
  const tone = a.verdict === "upgrade" ? "bad" : a.verdict === "watch" ? "warn" : "ok";
  const lines = a.reasons.map((r) =>
    r.kind === "cpu"
      ? tr("The CPU was at its limit {share} of the time: agents wait for each other and get slow.", { share: pct(r.share ?? 0) })
      : r.kind === "memory"
        ? tr("Memory was nearly full {share} of the time: agents and builds can fail.", { share: pct(r.share ?? 0) })
        : tr("The disk is {n} % full.", { n: r.pct ?? 0 }),
  );
  const sizes = [
    a.suggest.cores ? tr("about {n} cores (now {now})", { n: a.suggest.cores, now: s.cores }) : "",
    a.suggest.memGb ? tr("about {n} GB of memory (now {now} GB)", { n: a.suggest.memGb, now: s.memGb }) : "",
    a.suggest.disk ? tr("a bigger disk") : "",
  ].filter(Boolean);
  return (
    <div className="lverdict">
      <Badge tone={tone}>{head}</Badge>
      <div>
        {lines.length ? lines.map((l) => <p key={l}>{l}</p>) : <p>{tr(h.days === 1 ? "In the last day {machine} kept up: CPU and memory were rarely at their limit." : "In the last {n} days {machine} kept up: CPU and memory were rarely at their limit.", { n: h.days, machine })}</p>}
        {sizes.length > 0 && <p className="muted">{tr("Next step for {machine}: {sizes}. Measure again after the upgrade.", { machine, sizes: sizes.join(", ") })}</p>}
      </div>
    </div>
  );
}

/** ⌘K's switch between this server and the paired computer (App.tsx sends it, the page answers like M). */
export const LOAD_MACHINE = "taskdesk:load-machine";

export function LoadPage({ server }: { server: boolean }) {
  const tr = useT();
  const [days, setDays] = useState(7);
  const [machine, setMachine] = useState<"server" | "computer">("server");
  const [h, setH] = useState<LoadHistory | null>(null);
  // The paired computer's name (server mode), from the server's answer; null: no switch.
  const [computer, setComputer] = useState<string | null>(null);
  const [error, setError] = useState("");
  const wantComputer = useRef(false);
  useEffect(() => {
    let live = true;
    const load = () =>
      api
        .loadHistory(days, machine)
        .then((r) => {
          if (!live) return;
          setH(r);
          setError("");
          setComputer(r.computer?.name ?? null);
          if (wantComputer.current && r.computer && machine === "server") setMachine("computer");
          wantComputer.current = false;
          if (!r.computer && machine === "computer") setMachine("server");
        })
        .catch((e: Error) => {
          if (!live) return;
          // The computer was unpaired meanwhile: back to the server.
          if (machine === "computer") setMachine("server");
          else setError(e.message);
        });
    setH(null);
    void load();
    const timer = setInterval(load, 60_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [days, machine]);
  const hasComputer = useRef(false);
  hasComputer.current = !!computer;
  // ⌘K "Load: this server or your computer" (App.tsx): the same switch as M.
  useEffect(() => {
    // Right after the page opened the server's first answer may not be here yet: then the computer once it says one.
    const on = () => (hasComputer.current ? setMachine((m) => (m === "server" ? "computer" : "server")) : (wantComputer.current = true));
    window.addEventListener(LOAD_MACHINE, on);
    return () => window.removeEventListener(LOAD_MACHINE, on);
  }, []);
  // D steps through 1 / 7 / 30 days, like on Usage; M between this server and your computer.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || isTyping(e)) return;
      const k = e.key.toLowerCase();
      if (k === "d") {
        e.preventDefault();
        setDays((d) => DAYS[(DAYS.indexOf(d) + 1) % DAYS.length]);
      } else if (k === "m" && hasComputer.current) {
        // M switches between this server and your computer.
        e.preventDefault();
        setMachine((m) => (m === "server" ? "computer" : "server"));
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);
  const s = h?.stats;
  const onComputer = machine === "computer" && !!computer;
  return (
    <>
      <SetTitle title={tr("Load")} sub={onComputer ? tr("Is your computer big enough for the chats that move there?") : server ? tr("Is this server big enough for its agents?") : tr("Is this computer big enough for its agents?")}>
        <Segmented label={tr("Days")} value={String(days)} onChange={(v) => setDays(Number(v) as typeof days)} options={DAYS.map((d) => ({ value: String(d), label: d === 1 ? tr("1 day") : tr("{n} days", { n: d }), tip: tr("The last {n} days · D", { n: d }) }))} />
      </SetTitle>
      {computer && (
        <div className="lmachine">
          <Segmented
            label={tr("Machine")}
            value={machine}
            onChange={(v) => setMachine(v as typeof machine)}
            options={[
              { value: "server", label: tr("This server"), tip: tr("This server · M") },
              { value: "computer", label: computer, tip: tr("Your computer, while it is online · M") },
            ]}
          />
        </div>
      )}
      {error && <p className="muted">{error}</p>}
      {!h && !error && <LoadSkeleton label={tr("Loading…")} />}
      {h && s && (
        <>
          <Verdict h={h} server={server} computer={onComputer} />
          <div className="usum">
            <Card size="sm" data-tip={tr("Minutes in which the CPU was 90 % busy or more, or twice as many processes wanted a core as there are cores.")}>
              <b>{pct(s.cpuBusyShare)}</b>
              <span className="muted">{s.cores === 1 ? tr("CPU at its limit · 1 core") : tr("CPU at its limit · {n} cores", { n: s.cores })}</span>
            </Card>
            <Card size="sm" data-tip={tr("Minutes in which 90 % of the memory or more was used, or processes stalled waiting for memory.")}>
              <b>{pct(s.memTightShare)}</b>
              <span className="muted">{tr("memory nearly full · {n} GB", { n: s.memGb })}</span>
            </Card>
            {onComputer ? (
              <Card size="sm" data-tip={tr("CPU busy in the busiest 5 % of the minutes. Above 80 %, Dreamshift sends no new chats there.")}>
                <b>{s.cpuP95} %</b>
                <span className="muted">{tr("CPU at busy times")}</span>
              </Card>
            ) : (
              <Card size="sm" data-tip={tr("The number of runnable processes in the busiest 5 % of the minutes (load average). Above the number of cores, work waits.")}>
                <b>{s.loadP95.toLocaleString(loc())}</b>
                <span className="muted">{tr("load at busy times")}</span>
              </Card>
            )}
            <Card size="sm">
              <b>{s.tasksMax}</b>
              <span className="muted">{onComputer ? tr("chats working there at once (most)") : tr("chats working at once (most)")}</span>
            </Card>
            <Card size="sm">
              <b>{s.disk} %</b>
              <span className="muted">{tr("disk used")}</span>
            </Card>
          </div>
          <SetGroup title={tr("CPU and memory")}>
            <Chart h={h} />
          </SetGroup>
        </>
      )}
    </>
  );
}
