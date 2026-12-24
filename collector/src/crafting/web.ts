/** Downloads for the crafting data: static files of GitHub Pages and GitHub's raw host. */
import type { Clock } from '../rate-limit/clock.js';
import { parseRetryAfterMs } from '../rate-limit/headers.js';

export interface WebFile {
  /** Without the "W/" that depends on the compression. */
  etag: string;
  body: Uint8Array;
}

export interface Web {
  /** The file's current etag, without a download. */
  etag(url: string): Promise<string>;
  /** Undefined when there is no such file. */
  get(url: string): Promise<WebFile | undefined>;
}

/** How far apart GitHub's servers may date one deployment. */
const SAME_DEPLOYMENT_SECONDS = 600;

/**
 * Whether two etags name the same file. GitHub Pages makes them of the time and the size
 * ("6b2d1352-66bb51"), and its servers do not agree on the time: 36 seconds have been seen.
 */
export function isSameFile(a: string, b: string): boolean {
  if (a === b) return true;
  const [one, other] = [a, b].map((etag) => /^"([0-9a-f]{8})-([0-9a-f]+)"$/.exec(etag));
  if (!one || !other || one[2] !== other[2]) return false;
  return Math.abs(parseInt(one[1]!, 16) - parseInt(other[1]!, 16)) <= SAME_DEPLOYMENT_SECONDS;
}

const MAX_ATTEMPTS = 4;
const TIMEOUT_MILLIS = 120_000;
/** A server that asks for a longer pause gets it: the run fails and the next one goes on. */
const MAX_WAIT_MILLIS = 60_000;

/** Repeats after a lost connection, 429 and 5xx. Any other refusal is final. */
export function createWeb(userAgent: string, clock: Clock, fetchFn: typeof fetch = fetch): Web {
  async function request<T>(
    url: string,
    method: 'GET' | 'HEAD',
    read: (response: Response) => Promise<T>,
  ): Promise<T | undefined> {
    for (let attempt = 1; ; attempt++) {
      let problem: string;
      let wait = 1_000 * 2 ** attempt;
      try {
        const response = await fetchFn(url, {
          method,
          headers: { 'user-agent': userAgent },
          signal: AbortSignal.timeout(TIMEOUT_MILLIS),
        });
        if (response.ok) return await read(response);
        await response.body?.cancel();
        if (response.status === 404) return undefined;
        problem = `HTTP ${response.status}`;
        const headers = { 'retry-after': response.headers.get('retry-after') ?? '' };
        wait = Math.max(wait, parseRetryAfterMs(headers, clock.now()) ?? 0);
        if (response.status !== 429 && response.status < 500) attempt = MAX_ATTEMPTS;
      } catch (err) {
        problem = err instanceof Error ? err.message : String(err);
      }
      if (attempt >= MAX_ATTEMPTS || wait > MAX_WAIT_MILLIS) throw new Error(`${url}: ${problem}`);
      await clock.sleep(wait);
    }
  }

  const etagOf = (response: Response): string =>
    (response.headers.get('etag') ?? '').replace(/^W\//, '');

  return {
    async etag(url) {
      const etag = await request(url, 'HEAD', (response) => Promise.resolve(etagOf(response)));
      if (!etag) throw new Error(`${url}: ${etag === undefined ? 'HTTP 404' : 'no etag'}`);
      return etag;
    },
    get: (url) =>
      request(url, 'GET', async (response) => ({
        etag: etagOf(response),
        body: new Uint8Array(await response.arrayBuffer()),
      })),
  };
}
