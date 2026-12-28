// Types for fold.mjs (the service, the web and the kit import it).
/** The folded text and, for every UTF-16 unit of it, where its original character starts and ends. */
export type FoldMap = { text: string; from: number[]; to: number[] };
/** Whitespace, the same list on every platform. */
export function isSpace(u: number): boolean;
/** `fold` with the way back to the original offsets. */
export function foldMap(original: string, collapseSpaces?: boolean): FoldMap;
/** Case- and accent-insensitive form; compare only folded text with folded text. */
export function fold(s: string): string;
