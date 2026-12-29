/**
 * The trade site's own lists of filters and stats, stored as it sent them for the dashboard's trade
 * query badge. PoE2 only: pathofexile.com answers GitHub's runners with 403, which we respect.
 *
 * Two requests per run, one after the other, and never a retry. Any refusal or bad answer throws
 * before anything is written, so the last good files stay.
 */
import { gamePrefix, type GameId } from '@classolek/shared';
import type { ObjectStore } from '../checkpoint/object-store.js';
import { isPaused } from '../ops/controls.js';
import type { Clock } from '../rate-limit/clock.js';
import {
  activeRestrictionSec,
  hasUsedUpLimit,
  parseRateLimitRules,
  parseRetryAfterMs,
} from '../rate-limit/headers.js';
import type { HttpClient, HttpResponse } from '../sources/types.js';

/** Names the status file and the pause switch. */
export const TRADE_LISTS_WORKER = 'trade-lists';

/** Below the game's prefix. */
export const TRADE_FILTERS_PATH = 'trade/filters.json';
export const TRADE_STATS_PATH = 'trade/stats.json';

export const TRADE_DATA_URL = 'https://pathofexile2.com/api/trade/data';
const PAUSE_MILLIS = 5_000;

export interface TradeListsConfig {
  game: GameId;
  /** GitHub started the run by its schedule, so the pause switch counts. */
  scheduled: boolean;
  userAgent: string;
}

export interface TradeListsDeps {
  clock: Clock;
  http: HttpClient;
  /** The game's own data. */
  store: ObjectStore;
  /** The whole bucket, for `config/`. */
  bucket: ObjectStore;
  log: (message: string) => void;
}

/** The number of entries in each list, or that the run was paused. */
export type TradeListsSummary =
  { paused: true } | { paused: false; filters: number; stats: number };

export async function collectTradeLists(
  config: TradeListsConfig,
  deps: TradeListsDeps,
): Promise<TradeListsSummary> {
  if (config.game !== 'poe2') throw new Error('"trade-lists" exists for PoE2 only');
  if (config.scheduled && (await isPaused(deps.bucket, config.game, TRADE_LISTS_WORKER))) {
    return { paused: true };
  }

  // Read before the requests, so that a broken store costs the site none.
  const before = {
    filters: await storedCount(deps, TRADE_FILTERS_PATH, countFilters),
    stats: await storedCount(deps, TRADE_STATS_PATH, countStats),
  };

  const filters = await fetchList('filters', countFilters, before.filters, config, deps);
  assertMayContinue(filters.response, deps.clock.now());
  await deps.clock.sleep(PAUSE_MILLIS);
  const stats = await fetchList('stats', countStats, before.stats, config, deps);

  const encoder = new TextEncoder();
  await deps.store.put(TRADE_FILTERS_PATH, encoder.encode(filters.response.body));
  await deps.store.put(TRADE_STATS_PATH, encoder.encode(stats.response.body));
  return { paused: false, filters: filters.count, stats: stats.count };
}

async function fetchList(
  name: string,
  count: (data: unknown) => number,
  before: number | undefined,
  config: TradeListsConfig,
  deps: TradeListsDeps,
): Promise<{ response: HttpResponse; count: number }> {
  const url = `${TRADE_DATA_URL}/${name}`;
  let response: HttpResponse;
  try {
    response = await deps.http({
      url,
      headers: { 'user-agent': config.userAgent, accept: 'application/json' },
    });
  } catch (err) {
    throw new Error(`${url}: no answer: ${reason(err)}`, { cause: err });
  }
  if (response.status !== 200) {
    const retryAfter = response.headers['retry-after'];
    throw new Error(
      `${url}: HTTP ${response.status}` +
        (retryAfter === undefined ? '' : `, Retry-After: ${retryAfter}`),
    );
  }

  let entries: number;
  try {
    entries = count(JSON.parse(response.body));
  } catch (err) {
    throw new Error(`${url}: bad answer: ${reason(err)}`, { cause: err });
  }
  if (before !== undefined && entries < before / 2) {
    throw new Error(
      `${url}: only ${entries} entries, the stored list has ${before}. If the site really shrank ` +
        `it, delete ${gamePrefix(config.game)}trade/${name}.json in R2 and run again`,
    );
  }
  deps.log(`${name}: ${entries} entries (stored: ${before ?? 'none'})`);
  return { response, count: entries };
}

/** Throws when the first answer says that the site wants no second request now. */
function assertMayContinue({ headers }: HttpResponse, nowMs: number): void {
  const rules = parseRateLimitRules(headers);
  const penalty = activeRestrictionSec(rules);
  const wait = parseRetryAfterMs(headers, nowMs) ?? 0;
  if (penalty === 0 && wait === 0 && !hasUsedUpLimit(rules)) return;
  const seen = Object.entries(headers)
    .filter(([name]) => name.startsWith('x-rate-limit-') || name === 'retry-after')
    .map(([name, value]) => `${name}: ${value}`);
  throw new Error(`the trade site allows no second request now (${seen.join('; ')})`);
}

/** Entries of the stored list; undefined when there is none, or none that can be read. */
async function storedCount(
  deps: TradeListsDeps,
  key: string,
  count: (data: unknown) => number,
): Promise<number | undefined> {
  const bytes = await deps.store.get(key);
  if (!bytes) return undefined;
  try {
    return count(JSON.parse(new TextDecoder().decode(bytes)));
  } catch (err) {
    deps.log(`stored ${key} is unreadable and will be replaced: ${reason(err)}`);
    return undefined;
  }
}

/** Validates `{ result: [{ id, filters: [{ id }] }] }`. */
export const countFilters = (data: unknown): number => countEntries(data, 'filters', ['id']);

/** Validates `{ result: [{ id, entries: [{ type }] }] }`, the site's list of items. */
export const countItems = (data: unknown): number => countEntries(data, 'entries', ['type']);

/** Validates `{ result: [{ id, entries: [{ id, text }] }] }`. */
export const countStats = (data: unknown): number => countEntries(data, 'entries', ['id', 'text']);

function countEntries(data: unknown, listName: string, required: readonly string[]): number {
  const groups = field(data, 'result');
  if (!Array.isArray(groups) || groups.length === 0) {
    throw new Error('"result" must be a non-empty array');
  }
  let count = 0;
  groups.forEach((group: unknown, g) => {
    if (typeof field(group, 'id') !== 'string') throw new Error(`result[${g}] has no id`);
    const entries = field(group, listName);
    if (!Array.isArray(entries)) throw new Error(`result[${g}].${listName} must be an array`);
    entries.forEach((entry: unknown, e) => {
      for (const name of required) {
        if (typeof field(entry, name) !== 'string') {
          throw new Error(`result[${g}].${listName}[${e}] has no ${name}`);
        }
      }
    });
    count += entries.length;
  });
  if (count === 0) throw new Error('the list has no entries');
  return count;
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

/** `fetch` hides why a connection failed in `cause`. */
function reason(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error ? `${err.message} (${err.cause.message})` : err.message;
}
