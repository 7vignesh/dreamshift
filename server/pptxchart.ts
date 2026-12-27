// Charts in PowerPoint slides (docview.ts, pptxPage): a chart part (ppt/charts/chartN.xml) drawn as an SVG from the
// values PowerPoint keeps in the chart itself (numCache, strCache), so no embedded workbook is read. Bar and column
// (clustered, stacked, 100 %), line, area, pie, doughnut and scatter; one value axis with gridlines, category labels,
// a title and a legend. Other kinds (3D surfaces, radar, bubble, stock) draw what they can as columns or say so.
// Pure: the file's text only goes into the SVG escaped, colours only through the caller's checked `color`.
import { child, find, findAll, isOn, kids, type XmlNode } from './officezip.ts';
import { clip as cutAt } from '../web/imagerefs.ts';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

type Kind = 'bar' | 'line' | 'area' | 'pie' | 'doughnut' | 'scatter';
export type Series = { name: string; cats: string[]; vals: (number | null)[]; xs?: (number | null)[]; color?: string; points: Map<number, string>; noLine?: boolean; noMarker?: boolean };
/** `reversed`: the category or scatter x axis runs the other way ("Categories in reverse order"). */
export type Group = { kind: Kind; horizontal: boolean; reversed?: boolean; valueReversed?: boolean; grouping: string; series: Series[]; hole?: number; firstSliceAngle?: number };
export type Chart = { title?: string; groups: Group[]; legend?: string; displayBlanksAs?: 'gap' | 'span' | 'zero' };

const KINDS: Record<string, Kind> = {
  barChart: 'bar', bar3DChart: 'bar', lineChart: 'line', line3DChart: 'line', stockChart: 'line', radarChart: 'line',
  areaChart: 'area', area3DChart: 'area', pieChart: 'pie', pie3DChart: 'pie', ofPieChart: 'pie', doughnutChart: 'doughnut',
  scatterChart: 'scatter', bubbleChart: 'scatter',
};

/** A number as its Excel format shows it (docview.ts `formatNumber`). */
export type NumberFormat = (v: number, code: string, date1904: boolean) => string;

/** Points of a str/num cache (or a ref holding one), by their idx; `ptCount` sets the length. `format`: a number is
 *  shown with its point's format, else the cache's. */
function cache(n: XmlNode | undefined, format?: (v: number, code: string) => string): { pts: Map<number, string>; count: number } {
  const c = find(n, 'numCache') ?? find(n, 'strCache') ?? find(n, 'numLit') ?? find(n, 'strLit') ?? find(n, 'lvl');
  const pts = new Map<number, string>();
  const common = child(c, 'formatCode')?.text;
  for (const pt of findAll(c, 'pt')) {
    const raw = child(pt, 'v')?.text ?? '';
    const code = pt.attrs.formatCode ?? common;
    // Excel keeps a format to 255 characters; a longer one is no spreadsheet app's.
    const shown = format && code && code.length <= 255 && !/^general$/i.test(code) && raw.trim() && Number.isFinite(Number(raw));
    pts.set(Number(pt.attrs.idx) || 0, shown ? format(Number(raw), code) : raw);
  }
  const count = Math.min(5000, Number(child(c, 'ptCount')?.attrs.val) || (pts.size ? Math.max(...pts.keys()) + 1 : 0));
  return { pts, count };
}

const text = (n: XmlNode | undefined): string => findAll(n, 't').map((t) => t.text).join('');

/** Reads a chart part. `color` turns an spPr (or anything with a solidFill) into a checked colour; `format` writes the
 *  numbers of a category axis (dates are serial numbers in the file). Pure. */
export function readChart(tree: XmlNode, color: (n: XmlNode | undefined) => string | undefined, format?: NumberFormat): Chart | undefined {
  const plot = find(tree, 'plotArea');
  if (!plot) return undefined;
  const chart = find(tree, 'chart');
  const blanks = child(chart, 'dispBlanksAs')?.attrs.val;
  const displayBlanksAs = blanks === 'span' || blanks === 'zero' ? blanks : 'gap';
  const epoch = child(find(tree, 'chartSpace'), 'date1904');
  const date1904 = !!epoch && isOn(epoch.attrs.val, true);
  const label = format && ((v: number, code: string) => format(v, code, date1904));
  const groups: Group[] = [];
  for (const g of plot.children) {
    const kind = KINDS[g.name];
    if (!kind) continue;
    const zeroBlanks = displayBlanksAs === 'zero' && (kind === 'line' || kind === 'scatter');
    const series: Series[] = [];
    for (const s of kids(g, 'ser')) {
      const tx = child(s, 'tx');
      const name = child(tx, 'v')?.text ?? cache(tx).pts.get(0) ?? (text(tx) || `Series ${series.length + 1}`);
      const catN = child(s, 'cat') ?? child(s, 'xVal');
      const valN = child(s, 'val') ?? child(s, 'yVal');
      const c = cache(catN, kind === 'scatter' ? undefined : label); // a scatter's x values are places on its axis
      const v = cache(valN);
      const len = Math.max(c.count, v.count);
      const num = (x: string | undefined) => (x === undefined || x.trim() === '' || !Number.isFinite(Number(x)) ? null : Number(x));
      const cats = Array.from({ length: len }, (_, i) => c.pts.get(i) ?? String(i + 1));
      const vals = Array.from({ length: len }, (_, i) => {
        const value = v.pts.get(i);
        return zeroBlanks && v.count > 0 && !value?.trim() ? 0 : num(value);
      });
      const points = new Map<number, string>();
      for (const d of kids(s, 'dPt')) {
        const pc = color(child(d, 'spPr'));
        if (pc) points.set(Number(child(d, 'idx')?.attrs.val) || 0, pc);
      }
      const sp = child(s, 'spPr');
      // A line's colour is on its outline (a:ln), a bar's on its fill.
      const col = (kind === 'line' || kind === 'scatter' ? color(child(sp, 'ln')) : undefined) ?? color(sp) ?? color(child(sp, 'ln'));
      // No line: an outline without fill (a scatter of dots), or the scatter style "marker"; no dots: marker symbol none.
      const noLine = !!child(child(sp, 'ln'), 'noFill') || child(g, 'scatterStyle')?.attrs.val === 'marker';
      const noMarker = child(child(s, 'marker'), 'symbol')?.attrs.val === 'none';
      const xs = kind === 'scatter' ? cats.map((_, i) => catN ? num(c.pts.get(i)) : i + 1) : undefined;
      series.push({ name, cats, vals, xs, color: col, points, noLine, noMarker });
    }
    if (!series.length) continue;
    const grouping = child(g, 'grouping')?.attrs.val ?? (kind === 'bar' ? 'clustered' : 'standard');
    const axes = kids(g, 'axId').map((a) => a.attrs.val ?? '');
    const linked = plot.children.filter((a) => axes.includes(child(a, 'axId')?.attrs.val ?? '-'));
    const isReversed = (axis?: XmlNode) => child(child(axis, 'scaling'), 'orientation')?.attrs.val === 'maxMin';
    // Scatter charts have two numeric axes. Their positions distinguish x from y regardless of XML order.
    const xAxis = kind === 'scatter'
      ? linked.find((a) => a.name === 'valAx' && ['b', 't'].includes(child(a, 'axPos')?.attrs.val ?? ''))
      : linked.find((a) => a.name === 'catAx' || a.name === 'dateAx');
    const valueAxis = linked.find((a) => a.name === 'valAx' && a !== xAxis);
    const reversed = isReversed(xAxis);
    const valueReversed = isReversed(valueAxis);
    groups.push({ kind, horizontal: child(g, 'barDir')?.attrs.val === 'bar', reversed, valueReversed, grouping, series, hole: Number(child(g, 'holeSize')?.attrs.val) || undefined, firstSliceAngle: Number(child(g, 'firstSliceAng')?.attrs.val) || undefined });
  }
  if (!groups.length) return undefined;
  const t = child(chart, 'title');
  const deleted = child(chart, 'autoTitleDeleted')?.attrs.val;
  const all = groups.flatMap((g) => g.series);
  let title = t ? cache(child(t, 'tx')).pts.get(0) || text(t) || (all.length === 1 ? all[0]!.name : undefined) : undefined;
  if (!t && !isOn(deleted) && all.length === 1) title = all[0]!.name;
  const lg = child(chart, 'legend');
  return { title: title?.trim() || undefined, groups, legend: lg ? (child(lg, 'legendPos')?.attrs.val ?? 'r') : undefined, displayBlanksAs };
}

/** A round step for about `n` ticks between lo and hi. Pure. */
export function niceTicks(lo: number, hi: number, n = 5): number[] {
  if (!(hi > lo)) hi = lo + 1;
  const raw = (hi - lo) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 1e-9 && out.length < 50; v += step) out.push(Number(v.toPrecision(12)));
  if (out[out.length - 1]! < hi) out.push(Number((out[out.length - 1]! + step).toPrecision(12)));
  return out;
}

/** Decimals that write `s` exactly, up to twelve (a step of 2.5 needs one, 0.25 two, 0.00001 five). */
const places = (s: number) => {
  for (let d = 0; d < 12; d++) if (Math.abs(Number(s.toFixed(d)) - s) < 1e-6 * Math.abs(s)) return d;
  return 12;
};

/**
 * A short number for an axis label: 1,200 / 1.5k / 2.3M / 0.25. `step` is the axis' tick step: the label then
 * keeps enough decimals to tell two ticks apart (122.5k, not 123k). Pure.
 */
export function shortNum(v: number, pct = false, step?: number): string {
  if (pct) return `${Math.round(v)}%`;
  const a = Math.abs(v);
  if (a < 1000) return String(Number(v.toFixed(step ? places(step) : a >= 10 ? 1 : 2)));
  if (a < 1e4) return step ? Number(v.toFixed(places(step))).toLocaleString('en-US', { maximumFractionDigits: 12 }) : Math.round(v).toLocaleString('en-US');
  const units = [1e3, 1e6, 1e9];
  let u = a >= 1e9 ? 2 : a >= 1e6 ? 1 : 0;
  const label = () => {
    const x = v / units[u]!;
    const d = step ? places(step / units[u]!) : Math.abs(x) >= 100 ? 0 : Math.abs(x) >= 10 ? 1 : 2;
    return Number(x.toFixed(d));
  };
  let text = label();
  // A value that rounds to 1000 reads in the next unit: 999,500 is 1M, not 1000k.
  if (Math.abs(text) >= 1000 && u < 2) {
    u++;
    text = label();
  }
  return `${text}${['k', 'M', 'B'][u]}`;
}

const clip = (s: string, n: number) => (s.length > n ? `${cutAt(s, n - 1)}…` : s);

/** The chart as an SVG that fills a box of `w`×`h` (any unit: only the ratio counts). `palette`: the theme's accents. Pure. */
export function chartSvg(chart: Chart, w: number, h: number, palette: string[]): string {
  const W = 1000;
  const H = Math.max(200, Math.round((W * h) / Math.max(1, w)));
  const fs = Math.max(16, Math.min(26, Math.round(Math.min(W, H * 1.6) / 40)));
  const pal = palette.length ? palette : ['#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47'];
  const colorAt = (i: number) => pal[i % pal.length]!;
  let svg = '';
  let top = fs * 0.8;
  if (chart.title) {
    svg += `<text x="${W / 2}" y="${top + fs * 1.1}" text-anchor="middle" font-size="${fs * 1.3}" fill="currentColor">${esc(clip(chart.title, 90))}</text>`;
    top += fs * 2;
  }
  const first = chart.groups[0]!;
  const round = first.kind === 'pie' || first.kind === 'doughnut';
  // Legend entries: a pie's points, else each series.
  const entries: { name: string; color: string }[] = round
    ? first.series[0]!.cats.map((c, i) => ({ name: c, color: first.series[0]!.points.get(i) ?? colorAt(i) }))
    : chart.groups.flatMap((g) => g.series).map((s, i) => ({ name: s.name, color: s.color ?? colorAt(i) }));
  const side = chart.legend === 'r' || chart.legend === 'l';
  let legendW = 0;
  let bottom = H - fs * 0.6;
  if (chart.legend && entries.length) {
    if (side) {
      legendW = Math.min(W * 0.32, fs * 1.8 + Math.max(...entries.map((e) => Math.min(22, e.name.length))) * fs * 0.55);
      const lx = chart.legend === 'r' ? W - legendW : fs * 0.5;
      const shown = entries.slice(0, Math.max(1, Math.floor((H - top) / (fs * 1.5))));
      const y0 = top + (H - top - shown.length * fs * 1.5) / 2;
      shown.forEach((e, i) => {
        const y = y0 + i * fs * 1.5;
        svg += `<rect x="${lx}" y="${y + fs * 0.15}" width="${fs * 0.8}" height="${fs * 0.8}" fill="${esc(e.color)}"/><text x="${lx + fs * 1.2}" y="${y + fs * 0.85}" font-size="${fs}" fill="currentColor">${esc(clip(e.name, 22))}</text>`;
      });
    } else {
      const item = (e: { name: string }) => fs * 2 + clip(e.name, 24).length * fs * 0.55;
      const total = entries.reduce((a, e) => a + item(e), 0);
      let x = Math.max(fs, (W - total) / 2);
      const y = chart.legend === 't' ? top : H - fs * 1.6;
      for (const e of entries) {
        if (x + item(e) > W) break;
        svg += `<rect x="${x}" y="${y + fs * 0.15}" width="${fs * 0.8}" height="${fs * 0.8}" fill="${esc(e.color)}"/><text x="${x + fs * 1.2}" y="${y + fs * 0.85}" font-size="${fs}" fill="currentColor">${esc(clip(e.name, 24))}</text>`;
        x += item(e);
      }
      if (chart.legend === 't') top += fs * 1.8;
      else bottom -= fs * 1.8;
    }
  }
  const left0 = chart.legend === 'l' ? legendW + fs : fs;
  const right0 = W - (chart.legend === 'r' ? legendW + fs : fs);

  if (round) {
    const s = first.series[0]!;
    const vals = s.vals.map((v) => Math.max(0, v ?? 0));
    const sum = vals.reduce((a, b) => a + b, 0);
    const cx = (left0 + right0) / 2;
    const cy = (top + bottom) / 2;
    const r = Math.max(10, Math.min(right0 - left0, bottom - top) / 2 - fs * 0.5);
    const hole = first.kind === 'doughnut' ? r * Math.min(0.9, Math.max(0.1, (first.hole ?? 50) / 100)) : 0;
    // Office measures the angle clockwise from the top of the chart.
    let a = ((first.firstSliceAngle ?? 0) - 90) * Math.PI / 180;
    if (sum > 0) {
      vals.forEach((v, i) => {
        if (!v) return;
        const fill = esc(s.points.get(i) ?? colorAt(i));
        const da = (v / sum) * Math.PI * 2;
        if (da >= Math.PI * 2 - 1e-9) {
          // One slice is the whole round: a disc, or for a doughnut a ring (a full-circle arc path would draw nothing).
          svg += hole
            ? `<circle cx="${cx}" cy="${cy}" r="${(r + hole) / 2}" fill="none" stroke="${fill}" stroke-width="${r - hole}"/>`
            : `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"/>`;
        } else {
          const p = (ang: number, rr: number) => `${(cx + rr * Math.cos(ang)).toFixed(2)} ${(cy + rr * Math.sin(ang)).toFixed(2)}`;
          const big = da > Math.PI ? 1 : 0;
          svg += `<path d="M${p(a, r)} A${r} ${r} 0 ${big} 1 ${p(a + da, r)} ${hole ? `L${p(a + da, hole)} A${hole} ${hole} 0 ${big} 0 ${p(a, hole)}` : `L${cx} ${cy}`}Z" fill="${fill}" stroke="#fff" stroke-width="2"/>`;
        }
        a += da;
      });
      if (hole) svg += `<circle cx="${cx}" cy="${cy}" r="${hole}" fill="none"/>`;
    }
    return wrap(svg, W, H);
  }

  // Axes charts: every group shares the value axis; the first group says whether bars lie horizontally.
  const horizontal = first.kind === 'bar' && first.horizontal;
  const scatter = first.kind === 'scatter';
  const series = chart.groups.flatMap((group) => group.series);
  const cats: string[] = [];
  // A longer series can name categories beyond the labels supplied by earlier series.
  for (const s of series) cats.push(...s.cats.slice(cats.length));
  const n = Math.max(1, ...series.map((s) => s.vals.length));
  const pctAll = chart.groups.every((g) => g.grouping === 'percentStacked');
  // Per group: each series' drawn values (stacked groups: their running totals).
  const drawn = chart.groups.map((g) => {
    const stacked = g.grouping === 'stacked' || g.grouping === 'percentStacked';
    const totals = Array.from({ length: n }, (_, i) => g.series.reduce((a, s) => a + Math.abs(s.vals[i] ?? 0), 0));
    const pos = new Array(n).fill(0);
    const neg = new Array(n).fill(0);
    return g.series.map((s) =>
      Array.from({ length: n }, (_, i) => {
        let v = s.vals[i];
        if (v == null || (g.kind === 'scatter' && s.xs?.[i] == null)) return null;
        if (g.grouping === 'percentStacked') v = totals[i] ? (v / totals[i]!) * 100 : 0;
        if (!stacked) return { lo: 0, hi: v };
        const base = v >= 0 ? pos[i] : neg[i];
        if (v >= 0) pos[i] += v;
        else neg[i] += v;
        return { lo: base as number, hi: (base as number) + v };
      }),
    );
  });
  const values = drawn.flat(2).flatMap((d) => (d ? [d.lo, d.hi] : []));
  let lo = Math.min(0, ...values);
  let hi = Math.max(0, ...values);
  // Use a tighter scale only when no group draws from a baseline (columns or filled areas).
  if (values.length && chart.groups.every((g) => g.kind === 'line' || g.kind === 'scatter')) {
    const highs = values.filter((_, i) => i % 2 === 1);
    lo = Math.min(...highs);
    hi = Math.max(...highs);
    if (lo > 0 && lo < hi * 0.5) lo = 0;
  }
  const ticks = niceTicks(lo, hi);
  const tickStep = ticks.length > 1 ? Math.abs(ticks[1]! - ticks[0]!) : 0;
  const vMin = ticks[0]!;
  const vMax = ticks[ticks.length - 1]!;
  const tickW = Math.max(...ticks.map((t) => shortNum(t, pctAll, tickStep).length)) * fs * 0.58 + fs * 0.6;
  const catW = horizontal ? Math.min((right0 - left0) * 0.3, Math.max(...cats.map((c) => clip(c, 18).length)) * fs * 0.55 + fs * 0.6) : 0;
  const L = left0 + (horizontal ? catW : tickW);
  const R = right0 - fs * 0.5;
  const T = top + fs * 0.5;
  const B = bottom - fs * 1.6;
  if (R - L < 20 || B - T < 20) return wrap(svg, W, H);
  // Value → position on the value axis, index → band on the category axis.
  const fraction = (v: number, min: number, max: number, reversed = false) =>
    (reversed ? max - v : v - min) / (max - min);
  const vPos = (v: number) => {
    const f = fraction(v, vMin, vMax, first.valueReversed);
    return horizontal ? L + f * (R - L) : B - f * (B - T);
  };
  const band = (horizontal ? B - T : R - L) / n;
  // The first category is next to the axis' start: at the left of columns, at the bottom of lying bars, as in
  // PowerPoint; a reversed axis turns either around. The series of one category follow the same way.
  const fromEnd = horizontal !== !!first.reversed;
  const cPos = (i: number) => (horizontal ? T : L) + band * ((fromEnd ? n - 1 - i : i) + 0.5);
  // Scatter: x values on their own axis.
  const xsAll = scatter ? first.series.flatMap((s) => (s.xs ?? []).filter((x, i): x is number => x != null && s.vals[i] != null)) : [];
  const xTicks = xsAll.length ? niceTicks(Math.min(...xsAll), Math.max(...xsAll)) : undefined;
  const xStep = xTicks && xTicks.length > 1 ? Math.abs(xTicks[1]! - xTicks[0]!) : 0;
  const xPos = (x: number) => L + fraction(x, xTicks![0]!, xTicks![xTicks!.length - 1]!, first.reversed) * (R - L);

  // Gridlines and value labels.
  for (const t of ticks) {
    const p = vPos(t);
    svg += horizontal
      ? `<line x1="${p}" y1="${T}" x2="${p}" y2="${B}" stroke="#d9d9d9" stroke-width="1"/><text x="${p}" y="${B + fs * 1.2}" text-anchor="middle" font-size="${fs * 0.85}" fill="#595959">${esc(shortNum(t, pctAll, tickStep))}</text>`
      : `<line x1="${L}" y1="${p}" x2="${R}" y2="${p}" stroke="#d9d9d9" stroke-width="1"/><text x="${L - fs * 0.4}" y="${p + fs * 0.3}" text-anchor="end" font-size="${fs * 0.85}" fill="#595959">${esc(shortNum(t, pctAll, tickStep))}</text>`;
  }
  // Category labels (or the scatter's x values), thinned so they do not overlap.
  if (xTicks) {
    for (const t of xTicks) svg += `<text x="${xPos(t)}" y="${B + fs * 1.2}" text-anchor="middle" font-size="${fs * 0.85}" fill="#595959">${esc(shortNum(t, false, xStep))}</text>`;
  } else {
    const room = horizontal ? fs * 1.1 : Math.max(...cats.map((c) => clip(c, 14).length), 1) * fs * 0.5 + fs * 0.4;
    const every = Math.max(1, Math.ceil(room / Math.max(1, band)));
    cats.forEach((c, i) => {
      if (i % every) return;
      svg += horizontal
        ? `<text x="${L - fs * 0.4}" y="${cPos(i) + fs * 0.3}" text-anchor="end" font-size="${fs * 0.85}" fill="#595959">${esc(clip(c, 18))}</text>`
        : `<text x="${cPos(i)}" y="${B + fs * 1.2}" text-anchor="middle" font-size="${fs * 0.85}" fill="#595959">${esc(clip(c, 14))}</text>`;
    });
  }
  const zero = vPos(Math.min(Math.max(0, vMin), vMax));
  svg += horizontal ? `<line x1="${zero}" y1="${T}" x2="${zero}" y2="${B}" stroke="#bfbfbf"/>` : `<line x1="${L}" y1="${zero}" x2="${R}" y2="${zero}" stroke="#bfbfbf"/>`;

  let si = 0;
  chart.groups.forEach((g, gi) => {
    const stacked = g.grouping === 'stacked' || g.grouping === 'percentStacked';
    const lanes = g.kind === 'bar' && !stacked ? g.series.length : 1;
    g.series.forEach((s, k) => {
      const col = esc(s.color ?? colorAt(si));
      si++;
      const d = drawn[gi]![k]!;
      if (g.kind === 'bar') {
        const inner = band * 0.7;
        const lw = inner / lanes;
        d.forEach((v, i) => {
          if (!v) return;
          const c0 = cPos(i) - inner / 2 + (stacked ? 0 : (fromEnd ? lanes - 1 - k : k) * lw);
          const a = vPos(v.lo);
          const b = vPos(v.hi);
          const fill = esc(s.points.get(i) ?? s.color ?? colorAt(si - 1));
          svg += horizontal
            ? `<rect x="${Math.min(a, b).toFixed(2)}" y="${c0.toFixed(2)}" width="${Math.abs(b - a).toFixed(2)}" height="${(lw * 0.95).toFixed(2)}" fill="${fill}"/>`
            : `<rect x="${c0.toFixed(2)}" y="${Math.min(a, b).toFixed(2)}" width="${(lw * 0.95).toFixed(2)}" height="${Math.abs(b - a).toFixed(2)}" fill="${fill}"/>`;
        });
        return;
      }
      const samples = d.map((v, i) => {
        if (!v) return null;
        const x = s.xs?.[i];
        if (scatter && (!xTicks || x == null)) return null;
        return [scatter && xTicks && x != null ? xPos(x) : cPos(i), vPos(v.hi)];
      });
      const pts = samples.filter((p): p is number[] => !!p);
      if (!pts.length) return;
      const pathPoints = g.kind === 'area' || chart.displayBlanksAs === 'span' ? pts : samples;
      const line = pathPoints.map((p, i) => p ? `${pathPoints[i - 1] ? 'L' : 'M'}${p[0]!.toFixed(2)} ${p[1]!.toFixed(2)}` : '').filter(Boolean).join(' ');
      if (g.kind === 'area') {
        const base = d.map((v, i) => (v ? [cPos(i), vPos(v.lo)] : null)).filter((p): p is number[] => !!p).reverse();
        svg += `<path d="${line} ${base.map((p) => `L${p[0]!.toFixed(2)} ${p[1]!.toFixed(2)}`).join(' ')}Z" fill="${col}" fill-opacity="${stacked ? 1 : 0.75}"/>`;
      } else {
        if (!s.noLine && pts.length > 1) svg += `<path d="${line}" fill="none" stroke="${col}" stroke-width="${fs * 0.18}" stroke-linejoin="round"/>`;
        if (!s.noMarker && (scatter || s.noLine || pts.length < 25)) for (const p of pts) svg += `<circle cx="${p[0]!.toFixed(2)}" cy="${p[1]!.toFixed(2)}" r="${fs * (s.noLine ? 0.35 : 0.22)}" fill="${col}"/>`;
      }
    });
  });
  return wrap(svg, W, H);
}

const wrap = (body: string, W: number, H: number) =>
  `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" xmlns="http://www.w3.org/2000/svg" font-family="inherit">${body}</svg>`;
