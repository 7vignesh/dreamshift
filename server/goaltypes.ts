// The first metric keeps the original storage format for existing Bots.
export const charts = ['area', 'line', 'bars', 'steps', 'dots', 'lollipop', 'progress'] as const;
export const chartColors = ['blue', 'green', 'purple', 'orange', 'gray'] as const;
export type Chart = (typeof charts)[number];
export type Goal = {
  id: string;
  metric: string;
  description?: string;
  source: string;
  unit: string;
  chart?: Chart;
  chartOverride?: Chart;
  color?: (typeof chartColors)[number];
  markers?: boolean;
  target: number;
  direction: 'up' | 'down';
  readings: { at: number; value: number | null; note?: string }[];
  tracking: boolean;
  remaining: number;
  paused: boolean;
};
export type Metrics = { goal?: Goal; moreGoals?: Goal[] };
export function metrics(bot?: Metrics | null): Goal[] {
  return bot?.goal ? [bot.goal, ...(bot.moreGoals ?? [])] : [];
}
export function metricFields([goal, ...rest]: Goal[]): Metrics {
  return { goal, moreGoals: rest.length ? rest : undefined };
}

/** The newest reading with a value, or null when none has one. */
export function goalLatest(goal: Goal): number | null {
  for (let i = goal.readings.length - 1; i >= 0; i--) {
    const value = goal.readings[i].value;
    if (value != null) return value;
  }
  return null;
}

/** Whether the newest reading with a value is at or past the target. */
export function goalOnTarget(goal: Goal): boolean {
  const latest = goalLatest(goal);
  if (latest == null) return false;
  return goal.direction === 'down' ? latest <= goal.target : latest >= goal.target;
}

/** A goal number with its unit, as the web shows it. */
export function formatGoalValue(value: number, unit: string, short = false): string {
  const rounded = Math.abs(value) >= 10 || Number.isInteger(value)
    ? Math.round(value * 10) / 10
    : Number(value.toFixed(1));
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  if (unit === '%') return `${Math.round(value * 100) / 100}%`;
  if (unit === '$') {
    const amount = Math.abs(value).toFixed(2);
    return value < 0 && amount !== '0.00' ? `-$${amount}` : `$${amount}`;
  }
  if (!unit) return text;
  if (short) return text;
  if (value === 1 && /^(runs|jobs|tests|builds|metrics)$/.test(unit)) return `${text} ${unit.slice(0, -1)}`;
  return `${text} ${unit}`;
}

/** How much a goal number went up or down, without a sign, to the same decimals as the number itself. */
export function formatGoalChange(change: number, unit: string, short = false): string {
  return formatGoalValue(Math.abs(change), unit, short);
}
