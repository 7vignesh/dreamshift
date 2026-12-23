import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseXml } from './officezip.ts';
import { chartSvg, niceTicks, readChart, shortNum } from './pptxchart.ts';

const C = 'xmlns:c="c" xmlns:a="a"';
const ser = (name: string, vals: number[], extra = '') =>
  `<c:ser><c:tx><c:strRef><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${name}</c:v></c:pt></c:strCache></c:strRef></c:tx>${extra}<c:cat><c:strRef><c:strCache><c:ptCount val="${vals.length}"/>${vals.map((_, i) => `<c:pt idx="${i}"><c:v>Q${i + 1}</c:v></c:pt>`).join('')}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:ptCount val="${vals.length}"/>${vals.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:val></c:ser>`;
const noColor = () => undefined;

test('readChart: series names, categories, values, kinds, colours and the legend', () => {
  const tree = parseXml(`<c:chartSpace ${C}><c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="stacked"/>${ser('A', [1, 2, 3], '<c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>')}${ser('B', [4, 5, 6])}</c:barChart><c:lineChart>${ser('L', [7, 8, 9])}</c:lineChart></c:plotArea><c:legend><c:legendPos val="b"/></c:legend></c:chart></c:chartSpace>`);
  const chart = readChart(tree, (n) => (n?.name === 'spPr' && n.children.length ? '#FF0000' : undefined))!;
  assert.equal(chart.title, undefined, 'autoTitleDeleted');
  assert.equal(chart.legend, 'b');
  assert.deepEqual(chart.groups.map((g) => [g.kind, g.grouping, g.series.length]), [['bar', 'stacked', 2], ['line', 'standard', 1]]);
  assert.deepEqual(chart.groups[0]!.series[0]!.cats, ['Q1', 'Q2', 'Q3']);
  assert.deepEqual(chart.groups[0]!.series[1]!.vals, [4, 5, 6]);
  assert.equal(chart.groups[0]!.series[0]!.color, '#FF0000');
  assert.equal(readChart(parseXml(`<c:chartSpace ${C}><c:chart><c:plotArea/></c:chart></c:chartSpace>`), noColor), undefined);
});

test('a chart title linked to a cell uses its cached text', () => {
  const tree = parseXml(`<c:chartSpace ${C}><c:chart><c:title><c:tx><c:strRef><c:f>Sheet1!$A$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Revenue &amp; costs</c:v></c:pt></c:strCache></c:strRef></c:tx></c:title><c:plotArea><c:barChart>${ser('Revenue', [10])}${ser('Costs', [6])}</c:barChart></c:plotArea></c:chart></c:chartSpace>`);
  const chart = readChart(tree, noColor)!;
  assert.equal(chart.title, 'Revenue & costs');
  assert.match(chartSvg(chart, 16, 9, []), />Revenue &amp; costs<\/text>/);
});

test('readChart: numbers on the category axis are shown with their format, a scatter keeps its x values', () => {
  const format = (v: number, code: string, date1904: boolean) => `${v}|${code}|${date1904}`;
  const nums = (tag: string, code: string, pts: string) => `<c:${tag}><c:numRef><c:numCache>${code}<c:ptCount val="2"/>${pts}</c:numCache></c:numRef></c:${tag}>`;
  const two = '<c:pt idx="0"><c:v>45292</c:v></c:pt><c:pt idx="1" formatCode="yyyy"><c:v>45323</c:v></c:pt>';
  const cats = (group: string, x: string, y: string, code: string, head = '') =>
    readChart(parseXml(`<c:chartSpace ${C}>${head}<c:chart><c:plotArea><c:${group}><c:ser>${nums(x, code, two)}${nums(y, code, two)}</c:ser></c:${group}></c:plotArea></c:chart></c:chartSpace>`), noColor, format)!.groups[0]!.series[0]!;
  const date = '<c:formatCode>m/d/yyyy</c:formatCode>';
  const line = cats('lineChart', 'cat', 'val', date);
  assert.deepEqual(line.cats, ['45292|m/d/yyyy|false', '45323|yyyy|false'], 'a point’s own format before the cache’s');
  assert.deepEqual(line.vals, [45292, 45323], 'the values stay numbers');
  assert.equal(cats('lineChart', 'cat', 'val', date, '<c:date1904 val="1"/>').cats[0], '45292|m/d/yyyy|true');
  assert.equal(cats('lineChart', 'cat', 'val', date, '<c:date1904 val="0"/>').cats[0], '45292|m/d/yyyy|false');
  assert.equal(cats('lineChart', 'cat', 'val', '<c:formatCode>General</c:formatCode>').cats[0], '45292', 'General: the number itself (a year)');
  assert.deepEqual(cats('scatterChart', 'xVal', 'yVal', date).xs, [45292, 45323]);
});

test('chartSvg: a long title cut at an emoji keeps it whole', () => {
  const svg = chartSvg({ title: `${'T'.repeat(88)}📈 more`, groups: [{ kind: 'bar', horizontal: false, grouping: 'clustered', series: [{ name: 'S', cats: ['Q1'], vals: [1], points: new Map() }] }] }, 16, 9, []);
  assert.ok(svg.includes(`>${'T'.repeat(88)}…</text>`));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(svg));
});

test('chartSvg: columns, a pie, and the file’s text only escaped', () => {
  const tree = parseXml(`<c:chartSpace ${C}><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>&lt;script&gt;x</a:t></a:r></a:p></c:rich></c:tx></c:title><c:plotArea><c:barChart><c:barDir val="col"/>${ser('A', [1, 2, 3])}</c:barChart></c:plotArea></c:chart></c:chartSpace>`);
  const svg = chartSvg(readChart(tree, noColor)!, 16, 9, ['#112233']);
  assert.ok(svg.startsWith('<svg class="chart"') && svg.includes('viewBox="0 0 1000 563"'));
  assert.equal((svg.match(/<rect /g) ?? []).length, 3, 'one bar per value');
  assert.ok(svg.includes('fill="#112233"'), 'the theme’s first accent');
  assert.ok(svg.includes('&lt;script&gt;x') && !svg.includes('<script'));
  const pie = parseXml(`<c:chartSpace ${C}><c:chart><c:plotArea><c:pieChart>${ser('P', [50, 25, 25])}</c:pieChart></c:plotArea><c:legend><c:legendPos val="r"/></c:legend></c:chart></c:chartSpace>`);
  const p = chartSvg(readChart(pie, noColor)!, 4, 3, ['#111111', '#222222', '#333333']);
  assert.equal((p.match(/<path /g) ?? []).length, 3, 'one slice per point');
  assert.ok(p.includes('>Q1<') && p.includes('fill="#333333"'), 'legend of the points, a colour each');
});

test('chartSvg: a doughnut with one value is a ring, not a filled disc', () => {
  for (const vals of [[5], [5, 0]]) {
    const svg = chartSvg({ groups: [{ kind: 'doughnut', horizontal: false, grouping: 'standard', hole: 50, series: [{ name: 'D', cats: vals.map((_, i) => `Q${i + 1}`), vals, points: new Map() }] }] }, 4, 3, ['#111111']);
    const ring = svg.match(/<circle [^>]*stroke="#111111"[^>]*>/)?.[0];
    assert.ok(ring && /fill="none"/.test(ring) && /stroke-width="[\d.]+"/.test(ring), vals.join());
    assert.ok(!/<circle [^>]*fill="#111111"/.test(svg), 'no filled disc');
  }
  const pie = chartSvg({ groups: [{ kind: 'pie', horizontal: false, grouping: 'standard', series: [{ name: 'P', cats: ['Q1'], vals: [5], points: new Map() }] }] }, 4, 3, ['#111111']);
  assert.ok(/<circle [^>]*fill="#111111"/.test(pie), 'a pie with one value stays a disc');
});

test('niceTicks and shortNum', () => {
  assert.deepEqual(niceTicks(0, 182), [0, 50, 100, 150, 200]);
  assert.deepEqual(niceTicks(0, 1), [0, 0.2, 0.4, 0.6, 0.8, 1]);
  assert.equal(shortNum(2600), '2,600');
  assert.equal(shortNum(25000), '25k');
  assert.equal(shortNum(3.2e6), '3.2M');
  assert.equal(shortNum(40, true), '40%');
});

test('shortNum: a rounded 1000 reads in the next unit, and the sign does not change the decimals', () => {
  assert.equal(shortNum(999500), '1M');
  assert.equal(shortNum(999999999), '1B');
  assert.equal(shortNum(12345), '12.3k');
  assert.equal(shortNum(-12345), '-12.3k');
});

test('shortNum: ticks closer than 0.0001, or a small step on large values, still get different labels', () => {
  const labels = (lo: number, hi: number) => {
    const ticks = niceTicks(lo, hi);
    return ticks.map((v) => shortNum(v, false, ticks[1]! - ticks[0]!));
  };
  assert.deepEqual(labels(0, 0.00004), ['0', '0.00001', '0.00002', '0.00003', '0.00004']);
  assert.deepEqual(labels(1_000_000, 1_000_050), ['1M', '1.00001M', '1.00002M', '1.00003M', '1.00004M', '1.00005M']);
  assert.deepEqual(labels(1000, 1000.00004), ['1,000', '1,000.00001', '1,000.00002', '1,000.00003', '1,000.00004']);
});

test('chartSvg: a line chart’s axis labels keep the tick step, so each label is its gridline', () => {
  const labels = (vals: number[]) => {
    const svg = chartSvg({ groups: [{ kind: 'line', horizontal: false, grouping: 'standard', series: [{ name: 'S', cats: vals.map((_, i) => `Q${i + 1}`), vals, points: new Map() }] }] }, 16, 9, []);
    return [...svg.matchAll(/text-anchor="end"[^>]*>([^<]+)</g)].map((m) => m[1]);
  };
  assert.deepEqual(labels([120500, 124000, 128000, 132000]), ['120k', '122.5k', '125k', '127.5k', '130k', '132.5k']);
  assert.deepEqual(labels([12100, 12600, 12900, 13200]), ['12k', '12.25k', '12.5k', '12.75k', '13k', '13.25k']);
  assert.deepEqual(labels([998100, 998600, 999000, 999200]), ['998k', '998.25k', '998.5k', '998.75k', '999k', '999.25k']);
  // 1,000 to 9,999 too: air pressure in hPa or a price near 2,000 must not repeat a label.
  assert.deepEqual(labels([1012.4, 1013.1, 1013.8]), ['1,012', '1,012.5', '1,013', '1,013.5', '1,014']);
  assert.deepEqual(labels([2000.1, 2000.4, 2000.9]), ['2,000', '2,000.2', '2,000.4', '2,000.6', '2,000.8', '2,001']);
  assert.deepEqual(labels([1201, 1224, 1238, 1262]), ['1,200', '1,220', '1,240', '1,260', '1,280']);
});

test('scatter charts do not invent an x coordinate for an uncached point', () => {
  const tree = parseXml('<c:chartSpace><c:chart><c:plotArea><c:scatterChart><c:ser>'
    + '<c:xVal><c:numLit><c:ptCount val="3"/><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="2"><c:v>30</c:v></c:pt></c:numLit></c:xVal>'
    + '<c:yVal><c:numLit><c:ptCount val="3"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt><c:pt idx="2"><c:v>3</c:v></c:pt></c:numLit></c:yVal>'
    + '</c:ser></c:scatterChart></c:plotArea></c:chart></c:chartSpace>');
  const chart = readChart(tree, noColor)!;
  assert.deepEqual(chart.groups[0]?.series[0]?.xs, [10, null, 30]);
  assert.equal([...chartSvg(chart, 16, 9, []).matchAll(/<circle /g)].length, 2);
});

test('scatter axes use only complete pairs, even when all x values are missing', () => {
  const draw = (xs: (number | null)[], vals: (number | null)[]) =>
    chartSvg({ groups: [{ kind: 'scatter', horizontal: false, grouping: 'standard', series: [
      { name: 'S', cats: ['A', 'B', 'C', 'D'], xs, vals, points: new Map() },
    ] }] }, 16, 9, []);
  assert.equal(draw([10, null, 20, 1000], [2, 1000, 4, null]), draw([10, null, 20, null], [2, null, 4, null]));
  const empty = draw([null, null, null, null], [2, 3, 4, 5]);
  assert.doesNotMatch(empty, /<circle |NaN|Infinity/);
});

test('chartSvg: lying bars start at the bottom and columns at the left; a reversed category axis turns them around', () => {
  const draw = (dir: string, orientation: string) => {
    const colors = ['#111111', '#222222'];
    const tree = parseXml(`<c:chartSpace ${C}><c:chart><c:plotArea><c:barChart><c:barDir val="${dir}"/>${ser('A', [1, 2, 3])}${ser('B', [3, 2, 1])}<c:axId val="7"/><c:axId val="8"/></c:barChart><c:catAx><c:axId val="7"/><c:scaling><c:orientation val="${orientation}"/></c:scaling></c:catAx><c:valAx><c:axId val="8"/></c:valAx></c:plotArea></c:chart></c:chartSpace>`);
    const svg = chartSvg(readChart(tree, noColor)!, 16, 9, colors);
    const at = dir === 'bar' ? 2 : 1;
    const byPlace = (re: RegExp) => [...svg.matchAll(re)].sort((a, b) => Number(a[at]) - Number(b[at])).map((m) => m[3]);
    return {
      labels: byPlace(/<text x="([\d.]+)" y="([\d.]+)"[^>]*>(Q\d)</g).join(' '),
      series: byPlace(/<rect x="([\d.]+)" y="([\d.]+)"[^>]*fill="#(\d)/g).join(''),
    };
  };
  // Top to bottom for bars, left to right for columns.
  assert.deepEqual(draw('bar', 'minMax'), { labels: 'Q3 Q2 Q1', series: '212121' });
  assert.deepEqual(draw('bar', 'maxMin'), { labels: 'Q1 Q2 Q3', series: '121212' });
  assert.deepEqual(draw('col', 'minMax'), { labels: 'Q1 Q2 Q3', series: '121212' });
  assert.deepEqual(draw('col', 'maxMin'), { labels: 'Q3 Q2 Q1', series: '212121' });
});

test('a literal series name reaches the legend and the automatic chart title', () => {
  const literal = ser('unused', [10]).replace(/<c:tx>.*?<\/c:tx>/, '<c:tx><c:v>Sales &amp; returns</c:v></c:tx>');
  const tree = parseXml('<c:chartSpace><c:chart><c:plotArea><c:barChart>' + literal + '</c:barChart></c:plotArea><c:legend/></c:chart></c:chartSpace>');
  const chart = readChart(tree, noColor)!;
  assert.equal(chart.title, 'Sales & returns');
  assert.equal(chart.groups[0]!.series[0]!.name, 'Sales & returns');
  assert.equal([...chartSvg(chart, 16, 9, []).matchAll(/>Sales &amp; returns<\/text>/g)].length, 2);
});

test('a reversed value axis puts rank 2 above rank 8', () => {
  const axis = (id: number, reversed: boolean) =>
    `<c:valAx><c:axId val="${id}"/><c:scaling><c:orientation val="${reversed ? 'maxMin' : 'minMax'}"/></c:scaling><c:axPos val="l"/></c:valAx>`;
  const markers = (valAx: string) => {
    const plot = `<c:lineChart>${ser('Rank', [8, 2])}<c:axId val="1"/><c:axId val="2"/></c:lineChart><c:catAx><c:axId val="1"/></c:catAx>${valAx}`;
    const chart = readChart(parseXml(`<c:chartSpace ${C}><c:chart><c:plotArea>${plot}</c:plotArea></c:chart></c:chartSpace>`), noColor)!;
    return [...chartSvg(chart, 16, 9, ['#123456']).matchAll(/<circle cx="[^"]+" cy="([^"]+)"/g)].map((m) => Number(m[1]));
  };
  const [normal8, normal2] = markers(axis(3, true) + axis(2, false)); // a reversed axis of another chart changes nothing
  const [reversed8, reversed2] = markers(axis(2, true));
  assert.ok(normal8! < normal2!);
  assert.ok(reversed8! > reversed2!, 'rank 2 should be above rank 8');
});
