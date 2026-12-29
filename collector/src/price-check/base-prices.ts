/**
 * The price lists that checks with a `target` fill, one object per league and base. Only this worker
 * writes them, one run at a time. The consumer reads them and deletes those of a base that is gone.
 */
import { getJson, putJson, type ObjectStore } from '../checkpoint/object-store.js';
import type { Price } from './price.js';
import type { CheckOutcome, QueuedCheck } from './queue.js';

export interface BasePrices {
  league: string;
  base: string;
  rows: Record<string, BasePrice>;
}

export interface BasePrice {
  /** The newest check, whatever came out of it. */
  checkId: string;
  checkedAt: string;
  status: CheckOutcome['status'];
  error: string | null;
  /** Listings found; null when the check failed. */
  total: number | null;
  /** The last price that was found, and when. A check that finds none does not take it away. */
  price: Price | null;
  pricedAt: string | null;
}

export const basePricesKey = (league: string, base: string): string =>
  `base-prices/${encodeURIComponent(league)}/${base}.json`;

export async function saveBasePrice(
  store: ObjectStore,
  { id, league, target }: QueuedCheck,
  checkedAt: string,
  { status, error, response, price }: CheckOutcome,
): Promise<void> {
  if (target === undefined || league === '') return;
  const { base, row } = target;
  const key = basePricesKey(league, base);
  const rows = new Map(Object.entries((await getJson<BasePrices>(store, key))?.rows ?? {}));
  const before = rows.get(row);
  rows.set(row, {
    checkId: id,
    checkedAt,
    status,
    error,
    total: response?.total ?? null,
    ...(price === null
      ? { price: before?.price ?? null, pricedAt: before?.pricedAt ?? null }
      : { price, pricedAt: checkedAt }),
  });
  await putJson(store, key, { league, base, rows: Object.fromEntries(rows) } satisfies BasePrices);
}
