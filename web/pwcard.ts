/** A typed expiry as a card keeps it: month MM and year YYYY, `""` when none was typed, null for one it cannot read
 *  ("1229", "13/29"), which the editor asks for again instead of saving the card without it. The same rule as the
 *  phones (ios PwCardValue.expiry, android PwEdit.expiryOf), all checked against web/cardexp.cases.json. */
export function cardExp(s: string | undefined): { expMonth: string; expYear: string } | "" | null {
  if (!s?.trim()) return "";
  const m = /^\s*(0?[1-9]|1[0-2])\s*[-/\s]\s*([0-9]{2}|[0-9]{4})\s*$/.exec(s);
  if (!m) return null;
  return { expMonth: m[1].padStart(2, "0"), expYear: m[2].length === 2 ? `20${m[2]}` : m[2] };
}

/** A saved card is sealed as one value: what the editor sends replaces all of it, and without a number it sends none of it.
 *  Says what is missing before a save would drop a typed field, an expiry it cannot read ("1229"), or (`hidesExp`: it has
 *  an expiry the form does not show) the saved expiry. */
export function cardProblem(v: Record<string, string>, hidesExp: boolean): "number" | "expiry" | null {
  if (!v.number) return ["name", "exp", "cvc", "zip"].some((f) => v[f]?.trim()) ? "number" : null;
  const e = cardExp(v.exp);
  return e === null || (hidesExp && !e) ? "expiry" : null;
}
