/**
 * From the listings of a search to one price. One or two of the cheapest are often underpriced, or bait,
 * so the cheapest price counts only when others ask about the same.
 */
import type { EconomySnapshotFile } from '@classolek/shared';

/** The trade site's id of a currency, such as "exalted" -> what one is worth in divine orbs. */
export type Rates = ReadonlyMap<string, number>;

export interface Amount {
  amount: number;
  /** The trade site's id. */
  currency: string;
}

export interface Price extends Amount {
  /** How many sellers it is the median of. */
  sellers: number;
  /** Whether enough of them ask about the same. If not, it is a rough one. */
  agreed: boolean;
}

/** How far above the first of them prices are still about the same. */
const SPREAD = 0.25;
/** How many ask about the same, at least. */
const AGREEING = 3;
/** How far off a rounded price may be. */
const TOLERANCE = 0.05;
/** For the error of floating point numbers, so that a price exactly at a limit is within it. */
const EPSILON = 1e-9;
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

/** An offer and what it is worth, in divine orbs, or in its own currency when there are no rates. */
interface Valued extends Offer {
  value: number;
}

/**
 * What the sellers agree on. Null without a listing that can be valued. The listings are entries of the
 * site's `fetch` answer.
 */
export function priceOf(listings: readonly object[], rates: Rates): Price | null {
  const offers = cheapestOfEach(listings, rates);
  const found = medianOf(offers.map(({ value }) => value));
  if (!found) return null;
  // Without rates, all of them are in the same currency.
  return rates.size > 0
    ? { ...found, ...wholePrice(found.amount, rates) }
    : { ...found, currency: offers[0]!.currency };
}

/** The cheapest listing, as its seller asks. It can be the underpriced one that the price skips. */
export function minimumOf(listings: readonly object[], rates: Rates): Amount | null {
  const [cheapest] = cheapestOfEach(listings, rates);
  return cheapest ? { amount: cheapest.amount, currency: cheapest.currency } : null;
}

/** Of the cheapest that agree, else of all. The values are sorted. */
function medianOf(values: readonly number[]): Omit<Price, 'currency'> | null {
  if (values.length === 0) return null;
  const agreeing = values
    .map((first, i) => values.slice(i).filter((value) => value <= first * (1 + SPREAD + EPSILON)))
    .find((group) => group.length >= AGREEING);
  const group = agreeing ?? values;
  // For an odd count both are the one in the middle.
  const low = group[Math.floor((group.length - 1) / 2)]!;
  const high = group[Math.floor(group.length / 2)]!;
  return { amount: (low + high) / 2, sellers: group.length, agreed: agreeing !== undefined };
}

/**
 * The listings of everybody else. An account can be given with or without the number behind its name, such as
 * "Name#1234", and without regard to case.
 */
export function withoutSeller(
  listings: readonly object[],
  account: string | undefined,
): readonly object[] {
  const wanted = account?.trim().toLowerCase() ?? '';
  if (wanted === '') return listings;
  return listings.filter((entry) => {
    const name = sellerOf(entry).toLowerCase();
    return name !== wanted && (wanted.includes('#') || name.replace(/#.*$/, '') !== wanted);
  });
}

function sellerOf(entry: object): string {
  const { listing } = entry as { listing?: { account?: { name?: unknown } | null } | null };
  const seller = listing?.account?.name;
  return typeof seller === 'string' ? seller : '';
}

function offerOf(entry: object): Offer[] {
  const { listing } = entry as {
    listing?: {
      price?: { amount?: unknown; currency?: unknown } | null;
    } | null;
  };
  const amount = listing?.price?.amount;
  const currency = listing?.price?.currency;
  if (!isPositive(amount) || typeof currency !== 'string') return [];
  return [{ amount, currency, seller: sellerOf(entry) }];
}

/**
 * The cheapest listing of each seller that can be valued, cheapest first. Without rates, only those in
 * the most frequent currency can.
 */
function cheapestOfEach(listings: readonly object[], rates: Rates): Valued[] {
  const offers = listings.flatMap(offerOf);
  const usual = mostFrequent(offers.map(({ currency }) => currency));
  const rateOf = (currency: string): number | undefined =>
    rates.size > 0 ? rates.get(currency) : currency === usual ? 1 : undefined;
  const seen = new Set<string>();
  return offers
    .flatMap((offer) => {
      const rate = rateOf(offer.currency);
      return rate === undefined ? [] : [{ ...offer, value: offer.amount * rate }];
    })
    .sort((a, b) => a.value - b.value)
    .filter(({ seller }) => {
      // Without a name, nobody can say that two are the same.
      if (seller === '') return true;
      if (seen.has(seller)) return false;
      seen.add(seller);
      return true;
    });
}

/** A whole amount in the most valuable orb that is close enough after rounding, else in the least valuable. */
export function wholePrice(divine: number, rates: Rates): Amount {
  const choices = PRICE_CURRENCIES.flatMap((currency) => {
    const rate = rates.get(currency);
    if (!isPositive(rate)) return [];
    const amount = Math.max(1, Math.round(divine / rate));
    return [{ currency, rate, amount, off: Math.abs(amount * rate - divine) / divine }];
  }).sort((a, b) => b.rate - a.rate);
  // Rates always have the divine orb.
  const { amount, currency } =
    choices.find(({ off }) => off <= TOLERANCE + EPSILON) ?? choices.at(-1)!;
  return { amount, currency };
}

/** The first one when several are. */
function mostFrequent(currencies: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const currency of currencies) counts.set(currency, (counts.get(currency) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}
