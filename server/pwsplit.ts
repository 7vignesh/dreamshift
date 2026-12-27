import { getDomainWithoutSuffix } from 'tldts';

// Guided split after a password import into a "free" (Fills at once) vault (#927):
// identifies cards and logins that look like banking, payments or shopping so the person can move them into a
// protected vault (approval / never) in one confirmed step. Pure, no network calls, no secrets read.

export type SplitCategory = 'card' | 'banking' | 'shopping';

export type SplitCandidate = {
  id: string;
  kind: string;
  title: string;
  hosts: string[];
  folder?: string;
};

export type SplitSuggestion = {
  id: string;
  title: string;
  host?: string;
  category: SplitCategory;
};

const BANKING_DOMAINS = [
  'paypal.com',
  'stripe.com',
  'wise.com',
  'transferwise.com',
  'revolut.com',
  'n26.com',
  'chase.com',
  'bankofamerica.com',
  'wellsfargo.com',
  'citibank.com',
  'citi.com',
  'capitalone.com',
  'americanexpress.com',
  'amex.com',
  'discover.com',
  'usbank.com',
  'pnc.com',
  'td.com',
  'schwab.com',
  'fidelity.com',
  'vanguard.com',
  'etrade.com',
  'robinhood.com',
  'interactivebrokers.com',
  'coinbase.com',
  'kraken.com',
  'binance.com',
  'klarna.com',
  'venmo.com',
  'cash.app',
  'mercury.com',
  'brex.com',
  'ramp.com',
  'ing.de',
  'ing.com',
  'dkb.de',
  'sparkasse.de',
  'commerzbank.de',
  'deutsche-bank.de',
  'postbank.de',
  'volksbank.de',
  'vr.de',
  'comdirect.de',
  'consorsbank.de',
  'traderepublic.com',
  'scalable.capital',
  'barclays.co.uk',
  'hsbc.com',
  'hsbc.co.uk',
  'lloydsbank.com',
  'natwest.com',
  'monzo.com',
  'starlingbank.com',
  'bunq.com',
  'ubs.com',
  'credit-suisse.com',
  'elster.de',
  'irs.gov',
  'hmrc.gov.uk',
  'creditkarma.com',
  'experian.com',
  'equifax.com',
  'transunion.com',
];

const SHOPPING_DOMAINS = [
  'ebay.com',
  'ebay.de',
  'ebay.co.uk',
  'etsy.com',
  'walmart.com',
  'target.com',
  'bestbuy.com',
  'costco.com',
  'shopify.com',
  'shop.app',
  'aliexpress.com',
  'temu.com',
  'shein.com',
  'otto.de',
  'ikea.com',
  'wayfair.com',
  'homedepot.com',
  'officedepot.com',
  'lowes.com',
  'instacart.com',
  'doordash.com',
  'ubereats.com',
  'uber.com',
  'lieferando.de',
  'booking.com',
  'airbnb.com',
  'expedia.com',
  'nike.com',
  'adidas.com',
  'steampowered.com',
  'playstation.com',
  'xbox.com',
  'nintendo.com',
  'store.apple.com',
];

// Multi-TLD retail/bank brands matched by second-level label (e.g. amazon.de, amazon.co.uk, zalando.fr, mediamarkt.de).
const SHOPPING_BRANDS = new Set(['amazon', 'zalando', 'mediamarkt', 'saturn', 'deliveroo', 'mercadolibre', 'mercadolivre', 'rakuten', 'flipkart']);

// Banking groups whose members each have their own domain, matched by the registrable label: sparkasse.de,
// sparkasse-hannover.de, volksbank-mittelhessen.de, raiffeisen.ch.
const BANKING_GROUPS = /^(?:sparkasse|volksbank|raiffeisen|raiffeisenbank)(?:-|$)/;

// Words of a title or folder, in English only: a bank of another language is found by its domain.
const BANKING_TEXT = /\b(bank|banking|broker|brokerage|credit\s*union|mortgage|tax|taxes|insurance|crypto|wallet|paypal|klarna)\b/i;
const SHOPPING_TEXT = /\b(shop|shopping|store|checkout|ecommerce|e-commerce|marketplace)\b/i;

function matchesDomain(host: string, list: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  for (const d of list) {
    if (h === d || h.endsWith(`.${d}`)) return true;
  }
  return false;
}

function matchesGroup(host: string): boolean {
  const label = getDomainWithoutSuffix(host.toLowerCase().replace(/\.$/, ''));
  return !!label && BANKING_GROUPS.test(label);
}

function matchesBrand(host: string, brands: ReadonlySet<string>): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  const label = getDomainWithoutSuffix(h);
  // Match brand only as the registrable label (e.g. amazon.com, www.amazon.co.uk, smile.amazon.de).
  return !!label && brands.has(label);
}

/** Classifies a single vault item as card, banking, shopping, or null (ordinary login/note). Pure. */
export function classifyItem(item: SplitCandidate): SplitCategory | null {
  if (item.kind === 'card') return 'card';
  if (item.kind !== 'login') return null;

  const hosts = item.hosts ?? [];
  for (const h of hosts) {
    if (matchesDomain(h, BANKING_DOMAINS) || matchesGroup(h)) return 'banking';
  }
  const text = `${item.title} ${item.folder ?? ''} ${hosts.join(' ')}`;
  if (BANKING_TEXT.test(text)) return 'banking';
  for (const h of hosts) {
    if (matchesDomain(h, SHOPPING_DOMAINS) || matchesBrand(h, SHOPPING_BRANDS)) return 'shopping';
  }
  if (SHOPPING_TEXT.test(`${item.title} ${item.folder ?? ''}`)) return 'shopping';

  return null;
}

const CAT_RANK: Record<SplitCategory, number> = { card: 0, banking: 1, shopping: 2 };

/** Returns items that look like cards, banking, or shopping, ordered by category then title. Pure. */
export function suggestProtected(items: readonly SplitCandidate[]): SplitSuggestion[] {
  const out: SplitSuggestion[] = [];
  for (const it of items) {
    const category = classifyItem(it);
    if (!category) continue;
    out.push({ id: it.id, title: it.title, ...(it.hosts[0] ? { host: it.hosts[0] } : {}), category });
  }
  return out.sort((a, b) => CAT_RANK[a.category] - CAT_RANK[b.category] || a.title.localeCompare(b.title));
}
