/** The text with Latin letters NFKD does not split (ı, ø, æ, ł, đ, þ, ß, …) spelled in ASCII; every other character as it was. */
export function spellLetters(s: string): string;
/** Accents dropped and spellLetters applied; case and other characters as they were. */
export function asciiFold(s: string): string;
/** A connector account name as the kit takes it: folded, lower case, dashes, at most 40; '' when nothing is left. */
export function accountName(s: string): string;
