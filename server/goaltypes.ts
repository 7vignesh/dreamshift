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
