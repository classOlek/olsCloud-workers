/**
 * The PoE2 trade site, without a login. Limits are not predicted: we ask without a pause until an answer
 * tells us to wait, and then wait that long before the next request of that kind. The site counts
 * searches and requests for listings apart.
 *
 * What it logs is public: the status and the rate limit headers of an answer, never a URL (it names the
 * league) or a body.
 */
import type { Clock } from '../rate-limit/clock.js';
import {
  activeRestrictionSec,
  parseRateLimitRules,
  parseRetryAfterMs,
  usedUpPeriodSec,
} from '../rate-limit/headers.js';
import type { HttpClient, HttpResponse } from '../sources/types.js';

const TRADE_URL = 'https://pathofexile2.com/api/trade';
const TIMEOUT_MILLIS = 30_000;
const TRIES = 3;
const RETRY_MILLIS = 5_000;
/** After a 429 that does not say how long. */
const DEFAULT_WAIT_MILLIS = 60_000;
/** A longer wait ends the run, so that no runner is held for it. */
const MAX_WAIT_MILLIS = 60_000;
/** The site's own limit for one request. */
const MAX_LISTINGS = 10;

type Kind = 'search' | 'fetch';

/** The site did not do what we asked. The message is for the result, not for a log. */
export class TradeSiteError extends Error {}
/** 401 or 403. We do not work around it. */
export class RefusedError extends TradeSiteError {}
/** The site wants a wait of more than a minute, or a longer one than the run may last. */
export class WaitTooLongError extends Error {}

export interface TradeSiteDeps {
  clock: Clock;
  http: HttpClient;
  log: (message: string) => void;
}

export interface SearchAnswer {
  searchId: string;
  total: number;
  /** Cheapest first. */
  ids: string[];
}

export class TradeSite {
  /** No request of a kind before its time. */
  private readonly waitUntil: Record<Kind, number> = { search: 0, fetch: 0 };

  constructor(
    private readonly config: { userAgent: string; deadline: number },
    private readonly deps: TradeSiteDeps,
  ) {}

  async search(query: object, league: string): Promise<SearchAnswer> {
    const path = `search/poe2/${encodeURIComponent(league)}`;
    const answer = await this.ask('search', path, JSON.stringify(query));
    const { id, total, result } = (answer ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || typeof total !== 'number' || !Array.isArray(result)) {
      throw new TradeSiteError('The trade site answered the search with something else');
    }
    return { searchId: id, total, ids: result.filter((entry) => typeof entry === 'string') };
  }

  /** The cheapest listings as the site sends them, without those that are gone meanwhile. */
  async listings({ searchId, ids }: SearchAnswer): Promise<object[]> {
    if (ids.length === 0) return [];
    const wanted = ids.slice(0, MAX_LISTINGS).map(encodeURIComponent).join(',');
    const answer = await this.ask('fetch', `fetch/${wanted}?query=${encodeURIComponent(searchId)}`);
    const { result } = (answer ?? {}) as Record<string, unknown>;
    if (!Array.isArray(result)) {
      throw new TradeSiteError('The trade site answered with something else than listings');
    }
    return result.filter((entry) => typeof entry === 'object' && entry !== null);
  }

  /** The parsed body of a good answer. */
  private async ask(kind: Kind, path: string, body?: string): Promise<unknown> {
    let tries = 0;
    for (;;) {
      await this.awaitTurn(kind);
      const response = await this.request(path, body);
      this.deps.log(`${kind}: ${response ? describe(response) : 'no answer'}`);
      const status = response?.status ?? 0;
      if (response) this.noteWait(kind, response);
      if (status === 429) continue;
      if (status === 401 || status === 403) {
        throw new RefusedError(`The trade site refused the request (${status})`);
      }
      const answer = parse(response?.body);
      if (status === 200 && answer !== undefined) return answer;
      if (status >= 400 && status < 500) {
        const { error } = (answer ?? {}) as { error?: { message?: unknown } | null };
        const message = typeof error?.message === 'string' ? error.message : `HTTP ${status}`;
        throw new TradeSiteError(`The trade site did not accept the search: ${message}`);
      }
      tries += 1;
      if (tries === TRIES) {
        const last = response ? ` (HTTP ${status})` : '';
        throw new TradeSiteError(`The trade site gave no usable answer in ${TRIES} tries${last}`);
      }
      await this.deps.clock.sleep(RETRY_MILLIS);
    }
  }

  private async request(path: string, body?: string): Promise<HttpResponse | undefined> {
    try {
      return await this.deps.http({
        url: `${TRADE_URL}/${path}`,
        headers: {
          'user-agent': this.config.userAgent,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body }),
        timeoutMillis: TIMEOUT_MILLIS,
      });
    } catch {
      return undefined;
    }
  }

  private noteWait(kind: Kind, { status, headers }: HttpResponse): void {
    const now = this.deps.clock.now();
    const rules = parseRateLimitRules(headers);
    const wait = Math.max(
      parseRetryAfterMs(headers, now) ?? 0,
      activeRestrictionSec(rules) * 1000,
      usedUpPeriodSec(rules) * 1000,
    );
    this.waitUntil[kind] = now + (wait === 0 && status === 429 ? DEFAULT_WAIT_MILLIS : wait);
  }

  private async awaitTurn(kind: Kind): Promise<void> {
    const { clock, log } = this.deps;
    const until = this.waitUntil[kind];
    const wait = until - clock.now();
    if (wait <= 0) return;
    const seconds = Math.ceil(wait / 1000);
    if (wait > MAX_WAIT_MILLIS || until > this.config.deadline) {
      log(`the site wants ${seconds} s of waiting, too long for this run`);
      throw new WaitTooLongError();
    }
    log(`waiting ${seconds} s, as the site asked`);
    await clock.sleep(wait);
  }
}

function describe({ status, headers }: HttpResponse): string {
  const limits = Object.entries(headers)
    .filter(([name]) => name.startsWith('x-rate-limit-') || name === 'retry-after')
    .map(([name, value]) => `; ${name}: ${value}`);
  return `HTTP ${status}${limits.join('')}`;
}

function parse(body: string | undefined): unknown {
  try {
    return JSON.parse(body ?? '');
  } catch {
    return undefined;
  }
}
