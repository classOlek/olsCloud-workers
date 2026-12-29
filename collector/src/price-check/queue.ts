/**
 * The queue and the results of price checks in the bucket. The consumer fills the queue and reads the
 * results. An id is `9999999999999 - time in ms` and random hex digits, so a listing has the newest first.
 */
import { listKeys, putJson, type ObjectStore } from '../checkpoint/object-store.js';
import type { EngineSearch } from './engine.js';
import type { Price } from './price.js';

const QUEUE_PREFIX = 'price-checks/queue/';
const RESULTS_PREFIX = 'price-checks/results/';
const ID = /^(\d{13})-[0-9a-f]{8}$/;
const MAX_SUMMARY_BYTES = 1_800;
const MAX_ERROR_LENGTH = 200;

/** The part of a queued check that this worker needs. The rest goes into the result as it is. */
export interface QueuedCheck {
  id: string;
  queuedAt: string;
  league: string;
  name: string;
  text: string;
}

export interface CheckOutcome {
  status: 'done' | 'failed';
  /** For the operator, when failed. Never for a log. */
  error: string | null;
  /** EE2's version. */
  engine: string | null;
  search: EngineSearch | null;
  response: { searchId: string; total: number; listings: object[] } | null;
  price: Price | null;
}

export type CheckResult = QueuedCheck & CheckOutcome & { checkedAt: string };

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
    let stored: Partial<QueuedCheck> = {};
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (typeof parsed === 'object' && parsed !== null) stored = parsed;
    } catch {
      // Then it fails like an item that cannot be read, and does not stay in the queue for ever.
    }
    const string = (value: unknown, otherwise: string) =>
      typeof value === 'string' ? value : otherwise;
    return {
      ...stored,
      id,
      queuedAt: string(stored.queuedAt, new Date(queuedTime(id)).toISOString()),
      league: string(stored.league, ''),
      name: string(stored.name, 'Unknown item'),
      text: string(stored.text, ''),
    };
  }

  async hasResult(id: string): Promise<boolean> {
    return (await this.store.metadata(resultKey(id))) !== undefined;
  }

  async saveResult(result: CheckResult): Promise<void> {
    const queued = await this.store.metadata(queueKey(result.id));
    await putJson(this.store, resultKey(result.id), result, false, {
      summary: summaryOf(result, queued?.['summary']),
    });
  }

  remove(id: string): Promise<void> {
    return this.store.delete(queueKey(id));
  }
}

const queueKey = (id: string): string => `${QUEUE_PREFIX}${id}.json`;
const resultKey = (id: string): string => `${RESULTS_PREFIX}${id}.json`;

/**
 * What a list shows of the result, so that nobody has to read each object for it: the summary the check
 * was queued with, and what came of it. R2 takes 2 KB of metadata, ASCII only.
 */
function summaryOf(result: CheckResult, queued: string | undefined): string {
  const { response, price } = result;
  const encode = (error: string) =>
    encodeURIComponent(
      JSON.stringify({
        ...(readSummary(queued) ?? {
          n: cut(result.name, 100),
          l: cut(result.league, 60),
          q: result.queuedAt.slice(0, 30),
        }),
        c: result.checkedAt,
        st: result.status,
        ...(error === '' ? {} : { e: error }),
        ...(response ? { t: response.total } : {}),
        ...(price ? { p: [price.amount, price.currency, price.sellers] } : {}),
      }),
    );
  let error = cut(result.error ?? '', MAX_ERROR_LENGTH);
  while (error !== '' && encode(error).length > MAX_SUMMARY_BYTES) {
    error = cut(error, [...error].length - 10);
  }
  return encode(error);
}

function readSummary(encoded: string | undefined): object | undefined {
  try {
    const summary: unknown = JSON.parse(decodeURIComponent(encoded ?? ''));
    return typeof summary === 'object' && summary !== null ? summary : undefined;
  } catch {
    return undefined;
  }
}

/** Never leaves half of a character, which could not be encoded. */
const cut = (text: string, length: number): string =>
  [...Buffer.from(text).toString()].slice(0, Math.max(0, length)).join('');
