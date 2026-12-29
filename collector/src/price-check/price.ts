/**
 * From the listings of a search to one price. The consumer has the same rule for its other prices, so
 * both must give the same numbers.
 */
import type { EconomySnapshotFile } from '@classolek/shared';

/** The trade site's id of a currency, such as "exalted" -> what one is worth in divine orbs. */
export type Rates = ReadonlyMap<string, number>;

export interface Price {
  amount: number;
  /** The trade site's id. */
  currency: string;
  /** How many sellers it is made of, five at most. */
  sellers: number;
}

/** How many of the cheapest sellers make the price. */
const CHEAPEST = 5;
/** How far off a rounded price may be. */
const TOLERANCE = 0.05;
/** What a price is written in. */
const PRICE_CURRENCIES = ['divine', 'chaos', 'exalted'];

/** The trade site's ids of the currencies that count, by the names poe.ninja has for them. */
const IDS: ReadonlyMap<string, string> = new Map([
  ['Exalted Orb', 'exalted'],
  ['Divine Orb', 'divine'],
  ['Chaos Orb', 'chaos'],
  ['Regal Orb', 'regal'],
  ['Orb of Alchemy', 'alch'],
  ['Orb of Annulment', 'annul'],
  ['Vaal Orb', 'vaal'],
  ['Orb of Chance', 'chance'],
  ['Orb of Augmentation', 'aug'],
  ['Orb of Transmutation', 'transmute'],
  ['Mirror of Kalandra', 'mirror'],
]);

/** The part of poe.ninja's answer that we read. Nobody promises its shape. */
interface Overview {
  core?: { items?: Item[]; rates?: Record<string, unknown>; primary?: unknown };
  items?: Item[];
  lines?: ({ id?: unknown; primaryValue?: unknown } | null)[];
}
type Item = { id?: unknown; name?: unknown } | null;

const isPositive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Empty when the file does not say what a divine orb is worth. */
export function ratesOf(file: EconomySnapshotFile): Rates {
  const overview = file.categories?.exchange?.['Currency'] as Overview | null | undefined;
  if (typeof overview !== 'object' || overview === null) return new Map();
  const names = new Map<unknown, unknown>();
  for (const item of [...(overview.core?.items ?? []), ...(overview.items ?? [])]) {
    if (item?.id) names.set(item.id, item.name);
  }
  /** The site and poe.ninja have the same ids, but only the name is sure. */
  const idOf = (id: string): string => IDS.get(String(names.get(id))) ?? id;

  // First in the file's own currency.
  const values = new Map<string, number>();
  for (const line of Array.isArray(overview.lines) ? overview.lines : []) {
    if (typeof line?.id === 'string' && isPositive(line.primaryValue)) {
      values.set(idOf(line.id), line.primaryValue);
    }
  }
  // These win: the value of a cheap orb in a line has few digits.
  for (const [id, rate] of Object.entries(overview.core?.rates ?? {})) {
    if (isPositive(rate)) values.set(idOf(id), 1 / rate);
  }
  if (typeof overview.core?.primary === 'string') values.set(idOf(overview.core.primary), 1);

  const divine = values.get('divine');
  if (divine === undefined) return new Map();
  const known = new Set(IDS.values());
  return new Map(
    [...values].filter(([id]) => known.has(id)).map(([id, value]) => [id, value / divine]),
  );
}

interface Offer {
  amount: number;
  currency: string;
  /** Empty when the site did not name one. */
  seller: string;
}

/** Null without a listing that can be valued. The listings are entries of the site's `fetch` answer. */
export function priceOf(listings: readonly object[], rates: Rates): Price | null {
  const offers = listings.flatMap(offerOf);
  if (rates.size > 0) {
    const { median, sellers } = cheapestSellers(offers, (currency) => rates.get(currency));
    return median === null ? null : { ...wholePrice(median, rates), sellers };
  }
  const currency = mostFrequent(offers.map((offer) => offer.currency));
  if (currency === undefined) return null;
  const { median, sellers } = cheapestSellers(offers, (id) => (id === currency ? 1 : undefined));
  return median === null ? null : { amount: median, currency, sellers };
}

function offerOf(entry: object): Offer[] {
  const { listing } = entry as {
    listing?: {
      price?: { amount?: unknown; currency?: unknown } | null;
      account?: { name?: unknown } | null;
    } | null;
  };
  const amount = listing?.price?.amount;
  const currency = listing?.price?.currency;
  const seller = listing?.account?.name;
  if (!isPositive(amount) || typeof currency !== 'string') return [];
  return [{ amount, currency, seller: typeof seller === 'string' ? seller : '' }];
}

/** The median of the cheapest sellers, each with the cheapest listing. */
function cheapestSellers(
  offers: readonly Offer[],
  rateOf: (currency: string) => number | undefined,
): { median: number | null; sellers: number } {
  const valued = offers
    .flatMap(({ amount, currency, seller }) => {
      const rate = rateOf(currency);
      return rate === undefined ? [] : [{ value: amount * rate, seller }];
    })
    .sort((a, b) => a.value - b.value);
  const seen = new Set<string>();
  const values = valued
    .filter(({ seller }) => {
      // Without a name, nobody can say that two are the same.
      if (seller === '') return true;
      if (seen.has(seller)) return false;
      seen.add(seller);
      return true;
    })
    .slice(0, CHEAPEST)
    .map(({ value }) => value);
  if (values.length === 0) return { median: null, sellers: 0 };
  // For an odd count both are the one in the middle.
  const low = values[Math.floor((values.length - 1) / 2)]!;
  const high = values[Math.floor(values.length / 2)]!;
  return { median: (low + high) / 2, sellers: values.length };
}

/** A whole amount in the most valuable orb that is close enough after rounding, else in the least valuable. */
function wholePrice(divine: number, rates: Rates): { amount: number; currency: string } {
  const choices = PRICE_CURRENCIES.flatMap((currency) => {
    const rate = rates.get(currency);
    if (!isPositive(rate)) return [];
    const amount = Math.max(1, Math.round(divine / rate));
    return [{ currency, rate, amount, off: Math.abs(amount * rate - divine) / divine }];
  }).sort((a, b) => b.rate - a.rate);
  // The small extra is for the error of floating point numbers. Rates always have the divine orb.
  const { amount, currency } =
    choices.find(({ off }) => off <= TOLERANCE + 1e-9) ?? choices.at(-1)!;
  return { amount, currency };
}

/** The first one when several are. */
function mostFrequent(currencies: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const currency of currencies) counts.set(currency, (counts.get(currency) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}
