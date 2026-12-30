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
import { estimateOf } from './estimate.js';
import { minimumOf, priceOf, ratesOf, withoutSeller, type Amount, type Rates } from './price.js';
import type { RulesOutcome } from './pricing-rules.js';
import { CheckQueue, queuedTime, type CheckOutcome, type QueuedCheck } from './queue.js';
import { RefusedError, TradeSite, WaitTooLongError } from './trade-site.js';

/** Names the status file. */
export const PRICE_CHECKS_WORKER = 'price-checks';

const MAX_RUN_MILLIS = 15 * 60_000;
/** So that no runner is held for long: the site asks for minutes of waiting after 30 searches. The next run goes on with the queue. */
const MAX_RUN_CHECKS = 30;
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
  /** Why the run ended: `limit` is a wait that is too long for a run, `count` the most checks of one run. */
  stopReason: 'empty' | 'count' | 'time' | 'limit' | 'refused';
}

const FAILED = {
  status: 'failed',
  rules: null,
  response: null,
  minimum: null,
  price: null,
  estimate: null,
} as const;

/** What is published about a league. */
interface Economy {
  file: EconomySnapshotFile | null;
  rates: Rates;
}

export async function runPriceChecks(
  config: { userAgent: string },
  deps: PriceChecksDeps,
): Promise<PriceChecksSummary> {
  const { clock, store, log } = deps;
  const deadline = clock.now() + MAX_RUN_MILLIS;
  const queue = new CheckQueue(store);
  const site = new TradeSite({ ...config, deadline }, deps);
  const economies = new Map<string, Economy>();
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
      if (counts.done + counts.failed >= MAX_RUN_CHECKS) return await summary('count');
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
    if (check.problem !== undefined) {
      return { ...FAILED, error: check.problem, engine: null, search: null };
    }
    // One with its own search does not need the engine, and must not fail without it.
    if (check.search === undefined) engine ??= await (deps.loadEngine ?? loadEngine)(store);
    return work(check, await economyOf(check.league));
  }

  /** Whatever goes wrong here would go wrong again in the next run, so it is a result. */
  async function work(
    check: QueuedCheck,
    { file, rates }: Economy,
  ): Promise<CheckOutcome | 'limit'> {
    // The engine gets nothing else of the check: it is code of somebody else.
    const { text, league, bases } = check;
    let search: EngineSearch | null = check.search ?? null;
    let rules: RulesOutcome | null = null;
    let estimate: Amount | null = null;
    const version = search === null ? engine!.version : null;
    const failed = (error: string): CheckOutcome => ({
      ...FAILED,
      error,
      engine: version,
      search,
      rules,
      estimate,
    });
    try {
      if (search === null) {
        const answer = await engine!.read({ text, league, bases });
        if (!answer.ok) return failed(answer.error);
        search = answer.search;
        rules = answer.rules ?? null;
        estimate = estimateOf(answer.ninja, file, rates);
      }
      const found = await site.search(search.query, check.league);
      const listings = await site.listings(found);
      const counted = withoutSeller(listings, check.excludeSeller);
      const prices = {
        minimum: minimumOf(counted, rates),
        price: priceOf(counted, rates),
        estimate,
      };
      const response = { searchId: found.searchId, total: found.total, listings };
      return { status: 'done', error: null, engine: version, search, rules, response, ...prices };
    } catch (err) {
      if (err instanceof WaitTooLongError) return 'limit';
      refused = err instanceof RefusedError;
      return failed(err instanceof Error ? err.message : String(err));
    }
  }

  async function economyOf(league: string): Promise<Economy> {
    let economy = economies.get(league);
    if (!economy) {
      economy = parseEconomy(await store.get(economyPath(league)));
      economies.set(league, economy);
    }
    return economy;
  }
}

/** Empty for a league without published prices that can be read. */
function parseEconomy(bytes: Uint8Array | undefined): Economy {
  try {
    const file = JSON.parse(new TextDecoder().decode(bytes)) as EconomySnapshotFile;
    return { file, rates: ratesOf(file) };
  } catch {
    return { file: null, rates: new Map() };
  }
}
