// Vite writes compressed siblings for hashed scripts and styles. Only serve a coding the browser accepts.
// An explicit weight wins over the wildcard, including a refusal (gzip;q=0, *;q=1).
export function assetEncodings(header: string | undefined): ('br' | 'gzip')[] {
  const weights = new Map<string, number>();
  for (const part of (header ?? '').toLowerCase().split(',')) {
    const [coding, q] = part.trim().split(/\s*;\s*q\s*=\s*/);
    weights.set(coding, q === undefined ? 1 : Number(q));
  }
  const weight = (name: string) => weights.get(name) ?? weights.get('*') ?? 0;
  const codings = ['br', 'gzip'] as const;
  return codings.filter((c) => weight(c) > 0 && weight(c) >= weight('identity')).sort((a, b) => weight(b) - weight(a));
}
