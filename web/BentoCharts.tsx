import { useId, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { goalLatest, goalOnTarget, type Goal } from "../server/goaltypes.ts";
import { uiLocale, useT } from "./i18n.ts";

export { goalLatest, goalOnTarget };

export function formatGoalValue(value: number, unit: string, short = false): string {
  const rounded = Math.abs(value) >= 10 || Number.isInteger(value)
    ? Math.round(value * 10) / 10
    : Number(value.toFixed(1));
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  if (unit === "%") return `${Math.round(value)}%`;
  if (unit === "$") return `$${value.toFixed(2)}`;
  if (!unit) return text;
  if (short) return text;
  if (value === 1 && /^(runs|jobs|tests|builds|metrics)$/.test(unit)) return `${text} ${unit.slice(0, -1)}`;
  return `${text} ${unit}`;
}

export function formatGoalTarget(goal: Goal, compact = false): string {
  const op = goal.direction === "down" ? "≤" : "≥";
  if (compact && goal.unit && goal.unit !== "%" && goal.unit !== "$") {
    return `${op} ${formatGoalValue(goal.target, goal.unit, true)}`;
  }
  return `${op} ${formatGoalValue(goal.target, goal.unit)}`;
}

export function shortDay(at: number): string {
  return new Date(at).toLocaleDateString(uiLocale(), { month: "short", day: "numeric" });
}

function shortAxisDate(at: number, showTimes: boolean): string {
  return showTimes
    ? new Date(at).toLocaleTimeString(uiLocale(), { hour: "numeric", minute: "2-digit" })
    : shortDay(at);
}

function smoothPath(pts: [number, number][]): string {
  if (pts.length < 2) return "";
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    const k = 0.18;
    const minY = Math.min(p1[1], p2[1]), maxY = Math.max(p1[1], p2[1]);
    const c1x = Math.min(p2[0], p1[0] + (p2[0] - p0[0]) * k).toFixed(1);
    const c1y = Math.min(maxY, Math.max(minY, p1[1] + (p2[1] - p0[1]) * k)).toFixed(1);
    const c2x = Math.max(p1[0], p2[0] - (p3[0] - p1[0]) * k).toFixed(1);
    const c2y = Math.min(maxY, Math.max(minY, p2[1] - (p3[1] - p1[1]) * k)).toFixed(1);
    d += ` C${c1x},${c1y} ${c2x},${c2y} ${p2[0]},${p2[1]}`;
  }
  return d;
}

type ValidReading = { at: number; value: number; note?: string };

function validReadings(goal: Goal): ValidReading[] {
  return goal.readings.filter((r): r is ValidReading => r.value != null);
}

function goalTimeScale(goal: Goal, left: number, right: number) {
  const first = goal.readings[0].at;
  const span = goal.readings.at(-1)!.at - first;
  return (at: number) => span ? left + ((at - first) / span) * (right - left) : (left + right) / 2;
}

function goalPaths(goal: Goal, points: [number, number][], bottom: number) {
  let line = "", area = "", index = 0;
  let segment: [number, number][] = [];
  const isolated: [number, number][] = [];
  for (const [i, reading] of goal.readings.entries()) {
    if (reading.value == null) continue;
    segment.push(points[index++]);
    if (goal.readings[i + 1]?.value != null) continue;
    const path = smoothPath(segment);
    if (path) {
      line += path;
      area += `${path} L${segment.at(-1)![0]},${bottom} L${segment[0][0]},${bottom} Z`;
    } else if (index < points.length) isolated.push(segment[0]);
    segment = [];
  }
  return { line, area, isolated };
}

export function BentoSparkline({ goal, mini = false }: { goal: Goal; mini?: boolean }) {
  const gradId = useId();
  const wrapRef = useRef<HTMLSpanElement>(null);
  const [size, setSize] = useState(() => (mini ? { w: 52, h: 20 } : { w: 160, h: 40 }));

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) setSize({ w, h });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const readings = validReadings(goal);
  const ok = goalOnTarget(goal);
  const color = ok ? "var(--bento-ok)" : "var(--bento-off)";
  const pad = mini ? { l: 1, r: 3, t: 3, b: 2 } : { l: 0, r: 10, t: 6, b: 6 };
  const { w, h } = size;

  if (readings.length === 0) {
    const yMid = h / 2;
    return (
      <span ref={wrapRef} className={mini ? "bento-minispark" : "bento-spark"} aria-hidden="true">
        {/* design-lint: allow data sparkline */}
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="bento-svg">
          <line x1={pad.l} x2={w - pad.r} y1={yMid} y2={yMid} stroke="var(--ink-faint)" strokeOpacity={0.35} strokeDasharray="3 4" strokeWidth={1.2} />
        </svg>
      </span>
    );
  }

  const vals = readings.map((r) => r.value);
  let lo = Math.min(...vals, goal.target);
  let hi = Math.max(...vals, goal.target);
  const span = hi - lo || 1;
  lo -= span * 0.08;
  hi += span * 0.1;

  const x = goalTimeScale(goal, pad.l, w - pad.r);
  const Y = (v: number) => pad.t + ((hi - v) / (hi - lo)) * (h - pad.t - pad.b);
  const pts: [number, number][] = readings.map((r) => [x(r.at), Y(r.value)]);
  const { line, area, isolated } = goalPaths(goal, pts, h - pad.b);
  const lastPt = pts[pts.length - 1];
  const ty = Y(goal.target);

  return (
    <span ref={wrapRef} className={mini ? "bento-minispark" : "bento-spark"} aria-hidden="true">
      {/* design-lint: allow data sparkline */}
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="bento-svg">
        <defs>
          <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor={color} stopOpacity={mini ? 0.15 : 0.22} />
            <stop offset="1" stopColor={color} stopOpacity={0} />
          </linearGradient>
        </defs>
        <line x1={pad.l} x2={w - pad.r} y1={ty} y2={ty} stroke="var(--ink-faint)" strokeOpacity={0.45} strokeDasharray="3 4" strokeWidth={1.2} />
        {area && <path d={area} fill={`url(#${gradId})`} />}
        {line && <path d={line} fill="none" stroke={color} strokeWidth={mini ? 1.6 : 2} strokeLinecap="round" strokeLinejoin="round" />}
        {isolated.map(([x, y]) => <circle key={x} cx={x} cy={y} r={mini ? 1.6 : 2} fill={color} />)}
        <circle cx={lastPt[0]} cy={lastPt[1]} r={mini ? 3.5 : 5} fill={color} fillOpacity={0.18} />
        <circle cx={lastPt[0]} cy={lastPt[1]} r={mini ? 2 : 2.6} fill={color} />
      </svg>
    </span>
  );
}

export function BentoBigChart({ goal }: { goal: Goal }) {
  const tr = useT();
  const gradId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(320);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const height = 184;

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0) setWidth(el.clientWidth);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const readings = validReadings(goal);
  const ok = goalOnTarget(goal);
  const color = ok ? "var(--bento-ok)" : "var(--bento-off)";
  const pad = { l: 50, r: 14, t: 34, b: 20 };

  if (readings.length === 0) {
    return (
      <div ref={wrapRef} className="bento-bigchart bento-bigchart-empty">
        <span>{tr("Not enough readings for a chart yet")}</span>
      </div>
    );
  }

  const vals = readings.map((r) => r.value);
  let lo = Math.min(...vals, goal.target);
  let hi = Math.max(...vals, goal.target);
  const span = hi - lo || 1;
  lo -= span * 0.08;
  hi += span * 0.1;

  const x = goalTimeScale(goal, pad.l, width - pad.r);
  const Y = (v: number) => pad.t + ((hi - v) / (hi - lo)) * (height - pad.t - pad.b);
  const pts: [number, number][] = readings.map((r) => [x(r.at), Y(r.value)]);
  const { line, area, isolated } = goalPaths(goal, pts, height - pad.b);
  const lastPt = pts[pts.length - 1];
  const ty = Y(goal.target);
  const y0 = Y(vals[0]);
  const firstAt = goal.readings[0].at;
  const lastAt = goal.readings.at(-1)!.at;
  const singleTime = firstAt === lastAt;
  const showTimes = !singleTime && new Date(firstAt).toDateString() === new Date(lastAt).toDateString();

  const pickIndex = (e: PointerEvent<HTMLDivElement>) => {
    const el = wrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const idx = pts.findIndex(([left], i) => !pts[i + 1] || mouseX < (left + pts[i + 1][0]) / 2);
    setHoverIdx(idx);
  };

  const active = hoverIdx != null ? readings[hoverIdx] : null;
  const activePt = hoverIdx != null ? pts[hoverIdx] : null;
  const tipHalf = (tipRef.current?.offsetWidth ?? 120) / 2;
  const tipLeft = activePt ? Math.max(tipHalf, Math.min(width - tipHalf, activePt[0])) : 0;

  return (
    <div
      ref={wrapRef}
      className={`bento-bigchart${active ? " hover" : ""}`}
      onPointerMove={pickIndex}
      onPointerDown={pickIndex}
      onPointerLeave={() => setHoverIdx(null)}
    >
      {/* design-lint: allow interactive time series chart */}
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="bento-svg"
        role="img"
        aria-label={tr("Readings over time")}
      >
        <defs>
          <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor={color} stopOpacity={0.2} />
            <stop offset="1" stopColor={color} stopOpacity={0} />
          </linearGradient>
        </defs>
        <line x1={pad.l} x2={width - pad.r} y1={ty} y2={ty} stroke="var(--ink-faint)" strokeOpacity={0.7} strokeDasharray="3 4" strokeWidth={1.2} />
        {area && <path d={area} fill={`url(#${gradId})`} />}
        {line && <path d={line} fill="none" stroke={color} strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" />}
        {goal.markers !== false
          ? readings.map((r, i) => <circle key={r.at} cx={pts[i][0]} cy={pts[i][1]} r={r.note ? 4 : 2} fill={color} fillOpacity={0.55} />)
          : isolated.map(([x, y]) => <circle key={x} cx={x} cy={y} r={2} fill={color} />)}
        <circle cx={lastPt[0]} cy={lastPt[1]} r={5} fill={color} fillOpacity={0.18} />
        <circle cx={lastPt[0]} cy={lastPt[1]} r={2.6} fill={color} />
        <text x={pad.l - 8} y={y0 + 4} textAnchor="end">{formatGoalValue(vals[0], goal.unit)}</text>
        {Math.abs(ty - y0) > 14 && (
          <text x={pad.l - 8} y={ty + 4} textAnchor="end">{formatGoalValue(goal.target, goal.unit)}</text>
        )}
        <text x={x(firstAt)} y={height - 2} textAnchor={singleTime ? "middle" : "start"}>{shortAxisDate(firstAt, showTimes)}</text>
        {!singleTime && (
          <text x={width - pad.r} y={height - 2} textAnchor="end">{shortAxisDate(lastAt, showTimes)}</text>
        )}
        {activePt && (
          <>
            <line x1={activePt[0]} x2={activePt[0]} y1={pad.t} y2={height - pad.b} stroke="var(--ink-faint)" strokeOpacity={0.5} strokeWidth={1} />
            <circle cx={activePt[0]} cy={activePt[1]} r={5} fill="var(--surface)" stroke={color} strokeWidth={2.5} />
          </>
        )}
      </svg>
      <div ref={tipRef} className="bento-tip" style={{ left: `${tipLeft}px` }}>
        {active && (
          <>
            <span>{shortAxisDate(active.at, showTimes)}</span>{" "}
            <b>{formatGoalValue(active.value, goal.unit)}</b>
            {active.note && <em>{active.note}</em>}
          </>
        )}
      </div>
    </div>
  );
}

export function BentoSpendRing({ spent, cap, size, stroke }: { spent: number; cap: number; size: number; stroke: number }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const pct = cap > 0 ? Math.min(1, Math.max(0, spent / cap)) : spent > 0 ? 1 : 0;
  return (
    // design-lint: allow spend progress ring
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="bento-ring-svg" aria-hidden="true">
      <circle className="bento-ring-track" cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} />
      <circle
        className="bento-ring-val"
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - pct)}
      />
    </svg>
  );
}
