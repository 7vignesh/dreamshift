/** How many lines (0, 1 or 2) at `lines[i]` are a mail's quote header by its shape (address, date, ":" above "> " lines). */
export function quoteHeadAt(lines: string[], i: number): number;
/** Whether Outlook's header of the earlier mail starts at `lines[i]`, by its shape (sender, date with a time, recipient, one more field). */
export function outlookHeadAt(lines: string[], i: number): boolean;
/** A year and then a time ("14 décembre 2026 à 10:15", "2026年12月14日 10:15"), as a mail header's date. */
export const WHEN: RegExp;
