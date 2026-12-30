import type { EconomySnapshotFile } from '@classolek/shared';
import { describe, expect, it } from 'vitest';
import { minimumOf, priceOf, ratesOf, withoutSeller, type Rates } from './price.js';

/** 1 divine = 40 chaos = 200 exalted. */
const RATES: Rates = new Map([
  ['divine', 1],
  ['chaos', 1 / 40],
  ['exalted', 1 / 200],
  ['mirror', 1000],
]);
const NONE: Rates = new Map();
const EXALTED: Rates = new Map([['exalted', 1 / 358.7]]);

let sellers = 0;
const listing = (amount: number, currency = 'divine', name = `s${++sellers}`): object => ({
  id: 'x',
  listing: { price: { type: '~price', amount, currency }, account: { name } },
  item: {},
});
const all = (currency: string, ...amounts: number[]) =>
  amounts.map((amount) => listing(amount, currency));

describe('ratesOf', () => {
  const file = (Currency: unknown) =>
    ({ categories: { exchange: { Currency } } }) as unknown as EconomySnapshotFile;

  it('gives divine orbs whatever the currency of the file is, by the names of the items', () => {
    const rates = ratesOf(
      file({
        core: { primary: 'exalted', rates: { divine: 0.005, chaos: 0.2 } },
        items: [{ id: 'm', name: 'Mirror of Kalandra' }],
        lines: [
          { id: 'm', primaryValue: 200_000 },
          { id: 'divine', primaryValue: 1 }, // less exact than the rate
          { id: 'vaal', primaryValue: 0 },
          { id: 'splinter', primaryValue: 3 },
          null,
        ],
      }),
    );
    expect(Object.fromEntries(rates)).toEqual({
      divine: 1,
      exalted: 0.005,
      chaos: 0.025,
      mirror: 1000,
    });
  });

  it('is empty when nobody can say what a divine orb is worth', () => {
    expect(ratesOf(file(undefined)).size).toBe(0);
    expect(ratesOf(file({ core: { primary: 'chaos' } })).size).toBe(0);
    expect(ratesOf({} as EconomySnapshotFile).size).toBe(0);
  });
});

describe('withoutSeller', () => {
  const listings = ['Me#1234', 'me#5678', 'Meow#1', 'x'].map((name) => listing(1, 'divine', name));
  const left = (account?: string) =>
    withoutSeller(listings, account).map((l) => listings.indexOf(l));

  it('leaves out one account, with its number or all of that name', () => {
    expect(left('me#1234')).toEqual([1, 2, 3]);
    expect(left(' ME ')).toEqual([2, 3]);
    expect(left('nobody')).toEqual([0, 1, 2, 3]);
  });

  it('leaves out nothing without an account', () => {
    expect(left()).toHaveLength(4);
    expect(left('  ')).toHaveLength(4);
    expect(withoutSeller([{}, { listing: null }], 'me')).toHaveLength(2);
  });
});

describe('priceOf', () => {
  it.each([
    [[1, 2, 2, 3, 3, 3, 3, 4, 5, 5], 3, 4],
    [[1, 1, 2, 2, 2, 3, 3, 4, 4, 4], 2, 3],
    [[1, 5, 5, 5, 5, 6, 7, 8, 8, 9], 5, 5],
    [[2, 3, 5, 5, 5, 5, 5, 5, 5, 6], 5, 8],
    [[1, 1, 1, 2, 2, 2, 2], 1, 3],
  ])('takes the cheapest price that others agree with: %j', (amounts, amount, count) => {
    const price = { amount, currency: 'exalted', sellers: count, agreed: true };
    expect(priceOf(all('exalted', ...amounts).reverse(), NONE)).toEqual(price);
    expect(priceOf(all('exalted', ...amounts).reverse(), EXALTED)).toEqual(price);
  });

  it('counts a price that is exactly 25 % higher', () => {
    // Every rate has its own floating point error.
    for (let i = 1; i < 200; i += 1) {
      const rates: Rates = new Map([['exalted', 1 / (i * 1.7)]]);
      expect(priceOf(all('exalted', 4 * i, 5 * i, 5 * i), rates)).toMatchObject({ agreed: true });
      expect(priceOf(all('exalted', 4 * i, 5.01 * i, 5 * i), rates)?.agreed).toBe(false);
    }
  });

  it('is rough when no three agree', () => {
    expect(priceOf(all('divine', 3, 10), RATES)).toMatchObject({ sellers: 2, agreed: false });
    expect(priceOf(all('divine', 10, 20), RATES)).toEqual({
      amount: 15,
      currency: 'divine',
      sellers: 2,
      agreed: false,
    });
    expect(priceOf(all('divine', 1, 2, 4, 8, 16), RATES)).toMatchObject({
      amount: 4,
      sellers: 5,
      agreed: false,
    });
  });

  it('counts the cheapest listing of a seller only', () => {
    const one = Array.from({ length: 5 }, () => listing(2, 'divine', 'a'));
    const price = { amount: 2, currency: 'divine', sellers: 1, agreed: false };
    expect(priceOf(one, RATES)).toEqual(price);
    expect(priceOf([...one, listing(1, 'divine', 'a')], RATES)).toEqual({ ...price, amount: 1 });
  });

  it('compares currencies and writes a whole amount in the most valuable that is close enough', () => {
    expect(priceOf(all('exalted', 200), RATES)).toMatchObject({ amount: 1, currency: 'divine' });
    // 1.3 divine is 23 % off as 1 divine, and 52 chaos.
    expect(priceOf(all('exalted', 260), RATES)).toMatchObject({ amount: 52, currency: 'chaos' });
    // Too little for each of them.
    expect(priceOf(all('exalted', 0.2), RATES)).toMatchObject({ amount: 1, currency: 'exalted' });
  });

  it('leaves out what has no rate, no price or no sense', () => {
    const listings = [
      listing(1, 'unknown-orb'),
      { listing: { price: null } },
      {},
      listing(0),
      listing(7),
    ];
    expect(priceOf(listings, RATES)).toEqual({
      amount: 7,
      currency: 'divine',
      sellers: 1,
      agreed: false,
    });
    expect(priceOf(listings.slice(0, 4), RATES)).toBeNull();
  });

  it('takes the most frequent currency, unrounded, without rates', () => {
    const listings = [...all('divine', 1), ...all('exalted', 2.5, 4)];
    expect(priceOf(listings, NONE)).toEqual({
      amount: 3.25,
      currency: 'exalted',
      sellers: 2,
      agreed: false,
    });
    expect(priceOf([], NONE)).toBeNull();
  });
});

describe('minimumOf', () => {
  it('is the cheapest listing in the words of its seller, also when the price skips it', () => {
    // 90 exalted are less than half a divine orb.
    const listings = [...all('divine', 0.5, 0.5, 0.5), listing(90, 'exalted')];
    expect(minimumOf(listings, RATES)).toEqual({ amount: 90, currency: 'exalted' });
    expect(minimumOf([listing(1.5), listing(2)], RATES)).toEqual({
      amount: 1.5,
      currency: 'divine',
    });
  });

  it('leaves out what has no value', () => {
    const listings = [listing(1, 'unknown-orb'), {}, listing(0), listing(3, 'chaos')];
    expect(minimumOf(listings, RATES)).toEqual({ amount: 3, currency: 'chaos' });
    expect(minimumOf(listings.slice(0, 3), RATES)).toBeNull();
    // Without rates, only the most frequent currency has one.
    const mixed = [listing(1), ...all('exalted', 5, 4)];
    expect(minimumOf(mixed, NONE)).toEqual({ amount: 4, currency: 'exalted' });
    expect(minimumOf([], NONE)).toBeNull();
  });
});
