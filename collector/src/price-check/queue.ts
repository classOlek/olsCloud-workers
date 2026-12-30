/**
 * The queue and the results of price checks in the bucket. The consumer fills the queue and reads the
 * results. An id is `9999999999999 - time in ms` and random hex digits, so a listing has the newest first.
 */
import { listKeys, type ObjectStore } from '../checkpoint/object-store.js';
import type { EngineSearch } from './engine.js';
import type { Amount, Price } from './price.js';
import { readBases, type PricingBase, type RulesOutcome } from './pricing-rules.js';

const QUEUE_PREFIX = 'price-checks/queue/';
const RESULTS_PREFIX = 'price-checks/results/';
const ID = /^(\d{13})-[0-9a-f]{8}$/;
const MAX_SUMMARY_BYTES = 1_800;
const MAX_ERROR_LENGTH = 200;

/** Who queued a check. We only pass it on. */
interface Source {
  kind: string;
  agentId?: string;
  agentName?: string;
}

export interface QueuedCheck {
  id: string;
  queuedAt: string;
  by: string | null;
  source: Source | null;
  league: string;
  name: string;
  /** Empty when the check has a search. */
  text: string;
  /** Made by the consumer. Then there is no item to read. */
  search?: EngineSearch;
  /** The row of a price list that gets the price too. */
  target?: { base: string; row: string };
  /** An account of the trade site whose listings do not count for the prices. */
  excludeSeller?: string;
  /** Those that the item may be of, with their pricing rules. Only with a text. */
  bases?: PricingBase[];
  /** Why it cannot be checked. */
  problem?: string;
}

export interface CheckOutcome {
  status: 'done' | 'failed';
  /** For the operator, when failed. Never for a log. */
  error: string | null;
  /** EE2's version. */
  engine: string | null;
  search: EngineSearch | null;
  /** What became of the pricing rules. Null without `bases`, and when the item could not be read. */
  rules: RulesOutcome | null;
  response: { searchId: string; total: number; listings: object[] } | null;
  /** The cheapest listing, as its seller asks. */
  minimum: Amount | null;
  /** What the sellers agree on. */
  price: Price | null;
  /** What poe.ninja says about an item of this name. */
  estimate: Amount | null;
}

export type CheckResult = Omit<QueuedCheck, 'search' | 'problem'> &
  CheckOutcome & { checkedAt: string };

export const queuedTime = (id: string): number => 9_999_999_999_999 - Number(ID.exec(id)![1]);

export class CheckQueue {
  constructor(private readonly store: ObjectStore) {}

  /** Oldest first. */
  async ids(): Promise<string[]> {
    const keys = await listKeys(this.store, QUEUE_PREFIX);
    return keys
      .map((key) => key.slice(QUEUE_PREFIX.length).replace(/\.json$/, ''))
      .filter((id) => ID.test(id))
      .sort()
      .reverse();
  }

  /** Undefined when it was taken back. One that nobody can read becomes a check without text. */
  async read(id: string): Promise<QueuedCheck | undefined> {
    const bytes = await this.store.get(queueKey(id));
    if (!bytes) return undefined;
    const stored = parseObject(new TextDecoder().decode(bytes));
    const { kind, agentId, agentName } = asObject(stored['source']);
    // Only what we know, as what it should be, so that the result can always be stored.
    return {
      id,
      queuedAt: textOr(new Date(queuedTime(id)).toISOString(), stored['queuedAt']),
      by: textOr(null, stored['by']),
      source:
        typeof kind === 'string'
          ? {
              kind,
              ...(typeof agentId === 'string' ? { agentId } : {}),
              ...(typeof agentName === 'string' ? { agentName } : {}),
            }
          : null,
      // A part of keys and URLs.
      league: cut(textOr('', stored['league']), 80),
      name: textOr('Unknown item', stored['name']),
      text: textOr('', stored['text']),
      ...searchOf(stored['search']),
      ...targetOf(stored['target']),
      ...excludeSellerOf(stored['excludeSeller']),
      ...basesOf(stored),
    };
  }

  async isWaiting(id: string): Promise<boolean> {
    return (await this.store.metadata(queueKey(id))) !== undefined;
  }

  async hasResult(id: string): Promise<boolean> {
    return (await this.store.metadata(resultKey(id))) !== undefined;
  }

  /**
   * Stores nothing for a check that was taken back meanwhile. An outcome that cannot be written becomes a
   * failed one, or the same check would stop every run.
   */
  async saveResult(
    queued: QueuedCheck,
    checkedAt: string,
    outcome: CheckOutcome,
  ): Promise<CheckOutcome['status'] | 'canceled'> {
    // It is in the outcome already. JSON leaves it out.
    const check = { ...queued, problem: undefined };
    let result: CheckResult = { ...check, checkedAt, ...outcome };
    let body: string;
    try {
      body = JSON.stringify(result);
    } catch (err) {
      const error = `The result could not be written: ${err instanceof Error ? err.message : String(err)}`;
      const { engine } = outcome;
      result = { ...check, checkedAt, status: 'failed', error, engine, ...NOTHING };
      body = JSON.stringify(result);
    }
    const summary = summaryOf(result);
    if (!(await this.isWaiting(check.id))) return 'canceled';
    await this.store.put(resultKey(check.id), new TextEncoder().encode(body), { summary });
    return result.status;
  }

  remove(id: string): Promise<void> {
    return this.store.delete(queueKey(id));
  }
}

function searchOf(value: unknown): Pick<QueuedCheck, 'search'> {
  const { query, filters, unknownMods } = asObject(value);
  if (typeof query !== 'object' || query === null) return {};
  const list = (entries: unknown) => (Array.isArray(entries) ? entries : []);
  return {
    search: {
      query: asObject(query),
      filters: list(filters) as EngineSearch['filters'],
      unknownMods: list(unknownMods) as string[],
    },
  };
}

/** `base` becomes a part of a key. */
function targetOf(value: unknown): Pick<QueuedCheck, 'target'> {
  const { base, row } = asObject(value);
  return typeof base === 'string' && /^[\w-]{1,64}$/.test(base) && typeof row === 'string'
    ? { target: { base, row } }
    : {};
}

const excludeSellerOf = (value: unknown): Pick<QueuedCheck, 'excludeSeller'> =>
  typeof value === 'string' && value.trim() !== '' ? { excludeSeller: cut(value.trim(), 100) } : {};

/** Rules that nobody can read must not get lost, so then the check fails. */
function basesOf({ search, bases }: Record<string, unknown>): Partial<QueuedCheck> {
  if (searchOf(search).search !== undefined) return {};
  const read = readBases(bases);
  if (read === 'unusable') return { problem: 'The pricing rules of this check are not usable' };
  return read.length > 0 ? { bases: read } : {};
}

const queueKey = (id: string): string => `${QUEUE_PREFIX}${id}.json`;
const resultKey = (id: string): string => `${RESULTS_PREFIX}${id}.json`;

const NOTHING = {
  search: null,
  rules: null,
  response: null,
  minimum: null,
  price: null,
  estimate: null,
} as const;

/**
 * What a list shows of the result, so that nobody has to read each object for it. R2 takes 2 KB of
 * metadata, ASCII only.
 */
function summaryOf({
  source,
  response,
  minimum,
  price,
  estimate,
  rules,
  ...result
}: CheckResult): string {
  const summary = {
    n: cut(result.name, 100),
    l: cut(result.league, 60),
    q: cut(result.queuedAt, 30),
    ...(source ? { s: cut(source.kind, 20) } : {}),
    ...(source?.agentName === undefined ? {} : { a: cut(source.agentName, 60) }),
    c: result.checkedAt,
    st: result.status,
    ...(result.error === null ? {} : { e: cut(result.error, MAX_ERROR_LENGTH) }),
    ...(response ? { t: response.total } : {}),
    ...(price
      ? { p: [price.amount, cut(price.currency, 30), price.sellers, price.agreed ? 1 : 0] }
      : {}),
    ...(estimate ? { g: [estimate.amount, cut(estimate.currency, 30)] } : {}),
    ...(minimum ? { m: [minimum.amount, cut(minimum.currency, 30)] } : {}),
    ...(rules?.applied.length ? { r: rules.applied.length } : {}),
    ...(rules?.bases.length ? { o: rules.bases.slice(0, 3).map(({ id }) => id) } : {}),
  };
  const encode = () => encodeURIComponent(JSON.stringify(summary));
  // The least important text gets shorter first.
  for (const key of ['e', 'n', 'a', 'l'] as const) {
    while (summary[key] && encode().length > MAX_SUMMARY_BYTES) {
      summary[key] = cut(summary[key], [...summary[key]].length - 10);
    }
  }
  return encode();
}

function parseObject(json: string): Record<string, unknown> {
  try {
    return asObject(JSON.parse(json));
  } catch {
    // Then it fails like an item that cannot be read, and does not stay in the queue for ever.
    return {};
  }
}

const asObject = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

const textOr = <T>(otherwise: T, value: unknown): string | T =>
  typeof value === 'string' ? value : otherwise;

/** Never leaves half of a character, which could not be encoded. */
const cut = (text: string, length: number): string =>
  [...Buffer.from(text).toString()].slice(0, Math.max(0, length)).join('');
