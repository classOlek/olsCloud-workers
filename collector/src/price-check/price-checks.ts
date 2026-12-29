/**
 * Works through the queue of price checks, PoE2 only. For each item, Exiled Exchange 2 makes the search
 * (`engine.ts`), unless the check brought its own. Then the trade site gets one search and one request for the cheapest listings, and the result
 * is stored before the next one begins.
 *
 * This repository's logs are public. Nothing about an item, a league, a price, a listing or a person may
 * get into one, and no error message that could hold it: the reason of a failure is in the result.
 */
import { economyPath, type EconomySnapshotFile } from '@classolek/shared';
import type { ObjectStore } from '../checkpoint/object-store.js';
import type { Clock } from '../rate-limit/clock.js';
import type { HttpClient } from '../sources/types.js';
import { saveBasePrice } from './base-prices.js';
import { loadEngine, type Engine, type EngineSearch } from './engine.js';
import { priceOf, ratesOf, type Rates } from './price.js';
import { CheckQueue, queuedTime, type CheckOutcome, type QueuedCheck } from './queue.js';
import { RefusedError, TradeSite, WaitTooLongError } from './trade-site.js';

/** Names the status file. */
export const PRICE_CHECKS_WORKER = 'price-checks';

const MAX_RUN_MILLIS = 15 * 60_000;
const EXPIRES_MILLIS = 24 * 3_600_000;

export interface PriceChecksDeps {
  clock: Clock;
  http: HttpClient;
  /** The game's own data. */
  store: ObjectStore;
  log: (message: string) => void;
  /** Replaced in tests. */
  loadEngine?: (store: ObjectStore) => Promise<Engine>;
}

/** Counts only: it is printed. */
export interface PriceChecksSummary {
  done: number;
  failed: number;
  waiting: number;
  /** Why the run ended: `limit` is a wait that is longer than the run may last. */
  stopReason: 'empty' | 'time' | 'limit' | 'refused';
}

const FAILED = { status: 'failed', response: null, price: null } as const;

export async function runPriceChecks(
  config: { userAgent: string },
  deps: PriceChecksDeps,
): Promise<PriceChecksSummary> {
  const { clock, store, log } = deps;
  const deadline = clock.now() + MAX_RUN_MILLIS;
  const queue = new CheckQueue(store);
  const site = new TradeSite({ ...config, deadline }, deps);
  const rates = new Map<string, Rates>();
  let engine: Engine | undefined;
  let refused = false;
  const counts = { done: 0, failed: 0 };
  const summary = async (stopReason: PriceChecksSummary['stopReason']) => ({
    ...counts,
    waiting: (await queue.ids()).length,
    stopReason,
  });

  try {
    for (;;) {
      const [id] = await queue.ids();
      if (id === undefined) return await summary('empty');
      if (clock.now() >= deadline) return await summary('time');
      const check = await queue.read(id);
      if (!check) continue;
      if (await queue.hasResult(id)) {
        await queue.remove(id);
        continue;
      }

      const outcome = await outcomeOf(check);
      // The check stays in the queue.
      if (outcome === 'limit') return await summary('limit');
      const checkedAt = new Date(clock.now()).toISOString();
      // Before the result: a run that dies in between checks again and does not lose the price.
      if (await queue.isWaiting(id)) await saveBasePrice(store, check, checkedAt, outcome);
      const saved = await queue.saveResult(check, checkedAt, outcome);
      if (saved !== 'canceled') {
        await queue.remove(id);
        counts[saved] += 1;
      }
      log(`${id}: ${saved}`);
      if (refused) return await summary('refused');
    }
  } finally {
    await engine?.dispose();
  }

  /** Throws only what is wrong for every check: no engine, or no storage. */
  async function outcomeOf(check: QueuedCheck): Promise<CheckOutcome | 'limit'> {
    // Before the engine is needed, so that checks also expire while there is none.
    if (clock.now() - queuedTime(check.id) > EXPIRES_MILLIS) {
      return { ...FAILED, error: 'expired', engine: null, search: check.search ?? null };
    }
    // One with its own search does not need the engine, and must not fail without it.
    if (check.search === undefined) engine ??= await (deps.loadEngine ?? loadEngine)(store);
    return work(check, await ratesFor(check.league));
  }

  /** Whatever goes wrong here would go wrong again in the next run, so it is a result. */
  async function work(check: QueuedCheck, known: Rates): Promise<CheckOutcome | 'limit'> {
    let search: EngineSearch | null = check.search ?? null;
    const version = search === null ? engine!.version : null;
    const failed = (error: string): CheckOutcome => ({ ...FAILED, error, engine: version, search });
    try {
      if (search === null) {
        const answer = await engine!.read(check.text, check.league);
        if (!answer.ok) return failed(answer.error);
        search = answer.search;
      }
      const found = await site.search(search.query, check.league);
      const listings = await site.listings(found);
      const price = priceOf(listings, known);
      const response = { searchId: found.searchId, total: found.total, listings };
      return { status: 'done', error: null, engine: version, search, response, price };
    } catch (err) {
      if (err instanceof WaitTooLongError) return 'limit';
      refused = err instanceof RefusedError;
      return failed(err instanceof Error ? err.message : String(err));
    }
  }

  /** Empty for a league without published prices that can be read. */
  async function ratesFor(league: string): Promise<Rates> {
    let known = rates.get(league);
    if (!known) {
      known = parseRates(await store.get(economyPath(league)));
      rates.set(league, known);
    }
    return known;
  }
}

function parseRates(bytes: Uint8Array | undefined): Rates {
  try {
    return ratesOf(JSON.parse(new TextDecoder().decode(bytes)) as EconomySnapshotFile);
  } catch {
    return new Map();
  }
}
