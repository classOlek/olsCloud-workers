import { describe, expect, it } from 'vitest';
import type { EconomyIndexFile, EconomySnapshotFile, GameId } from '@classolek/shared';
import { ECONOMY_INDEX_PATH, ECONOMY_SCHEMA_VERSION, economyPath } from '@classolek/shared';
import type { HttpRequest, HttpResponse } from '../sources/types.js';
import { MemoryObjectStore, getJson } from '../checkpoint/object-store.js';
import { FakeClock } from '../rate-limit/clock.js';
import { economyExitCode } from '../run-summary.js';
import {
  EconomyCollector,
  fetchTrackedLeagues,
  POE1_ECONOMY_ENDPOINTS,
  POE2_ECONOMY_ENDPOINTS,
} from './poe-ninja.js';

const BASE = 'https://ninja.test';
const UA = 'poe-ladder-stats/0.1 (+contact@example.invalid)';

const CATEGORY_COUNT = POE1_ECONOMY_ENDPOINTS.reduce((sum, e) => sum + e.types.length, 0);

function okBody(url: string): string {
  return JSON.stringify({ lines: [{ from: url }] });
}

/** Fake poe.ninja: records requests, serves 200 JSON unless a rule matches. */
function makeHttp(rules: (req: HttpRequest) => HttpResponse | undefined = () => undefined) {
  const requests: HttpRequest[] = [];
  const http = (req: HttpRequest): Promise<HttpResponse> => {
    requests.push(req);
    const ruled = rules(req);
    return Promise.resolve(ruled ?? { status: 200, headers: {}, body: okBody(req.url) });
  };
  return { http, requests };
}

function makeCollector(
  http: (req: HttpRequest) => Promise<HttpResponse>,
  store: MemoryObjectStore,
  overrides: { leagues?: string[]; maxAttempts?: number; game?: GameId } = {},
) {
  return new EconomyCollector(
    {
      userAgent: UA,
      game: overrides.game ?? 'poe1',
      baseUrl: BASE,
      leagues: overrides.leagues ?? ['Mirage', 'Standard'],
      maxAttempts: overrides.maxAttempts ?? 3,
    },
    {
      clock: new FakeClock(Date.parse('2026-07-21T12:00:00.000Z')),
      http,
      objectStore: store,
      log: () => {},
    },
  );
}

describe('EconomyCollector', () => {
  it('caches every documented category into one file per league', async () => {
    const { http, requests } = makeHttp();
    const store = new MemoryObjectStore();
    const summary = await makeCollector(http, store).runOnce();

    expect(summary.requestCount).toBe(2 * CATEGORY_COUNT);
    expect(summary.leagues.map((l) => l.written)).toEqual([true, true]);
    expect(economyExitCode(summary)).toBe(0);

    for (const league of ['Mirage', 'Standard']) {
      const file = await getJson<EconomySnapshotFile>(store, economyPath(league));
      expect(file).toBeDefined();
      expect(file?.schemaVersion).toBe(ECONOMY_SCHEMA_VERSION);
      expect(file?.game).toBe('poe1');
      expect(file?.league).toBe(league);
      // The fake clock advances by the politeness gaps, so the timestamp sits
      // a few virtual seconds into the pass — same minute, never before it.
      expect(file?.fetchedAt).toMatch(/^2026-07-21T12:00:/);
      for (const endpoint of POE1_ECONOMY_ENDPOINTS) {
        expect(Object.keys(file?.categories[endpoint.key] ?? {})).toEqual([...endpoint.types]);
      }
    }
    // Every request carries the identifiable User-Agent and hits the league +
    // type query documented by poe.ninja.
    for (const req of requests) {
      expect(req.headers['user-agent']).toBe(UA);
      expect(req.url).toMatch(/\?league=(Mirage|Standard)&type=[A-Za-z]+$/);
    }
  });

  it('retries a 429 honoring Retry-After, then succeeds', async () => {
    let throttles = 0;
    const { http } = makeHttp((req) => {
      if (req.url.includes('type=Scarab') && throttles === 0) {
        throttles += 1;
        return { status: 429, headers: { 'retry-after': '2' }, body: '' };
      }
      return undefined;
    });
    const store = new MemoryObjectStore();
    const summary = await makeCollector(http, store, { leagues: ['Mirage'] }).runOnce();

    expect(throttles).toBe(1);
    expect(summary.leagues[0]?.written).toBe(true);
    expect(summary.requestCount).toBe(CATEGORY_COUNT + 1);
  });

  it('keeps the last good file and fails when a category stays down', async () => {
    const store = new MemoryObjectStore();
    const previous = new TextEncoder().encode('{"last":"good"}');
    await store.put(economyPath('Mirage'), previous);

    const { http } = makeHttp((req) =>
      req.url.includes('type=BaseType') ? { status: 500, headers: {}, body: 'boom' } : undefined,
    );
    const summary = await makeCollector(http, store, { leagues: ['Mirage'] }).runOnce();

    const result = summary.leagues[0];
    expect(result?.written).toBe(false);
    expect(result?.failures).toEqual([
      { endpoint: 'stashItem', type: 'BaseType', reason: 'server error (500)' },
    ]);
    expect(result?.categoriesFetched).toBe(CATEGORY_COUNT - 1);
    expect(economyExitCode(summary)).toBe(1);
    // All-or-nothing: the previous complete cache survives the failed pass.
    expect(await store.get(economyPath('Mirage'))).toEqual(previous);
  });

  it('fails an unknown category immediately without retrying (4xx)', async () => {
    let attempts = 0;
    const { http } = makeHttp((req) => {
      if (req.url.includes('type=Vial')) {
        attempts += 1;
        return { status: 404, headers: {}, body: 'nope' };
      }
      return undefined;
    });
    const summary = await makeCollector(http, new MemoryObjectStore(), {
      leagues: ['Mirage'],
    }).runOnce();

    expect(attempts).toBe(1);
    expect(summary.leagues[0]?.failures).toEqual([
      { endpoint: 'stashItem', type: 'Vial', reason: 'unexpected status 404' },
    ]);
  });

  it("one league's failure never blocks the other league's write", async () => {
    const { http } = makeHttp((req) =>
      req.url.includes('league=Mirage') ? { status: 503, headers: {}, body: '' } : undefined,
    );
    const store = new MemoryObjectStore();
    const summary = await makeCollector(http, store).runOnce();

    expect(summary.leagues.map((l) => ({ league: l.league, written: l.written }))).toEqual([
      { league: 'Mirage', written: false },
      { league: 'Standard', written: true },
    ]);
    expect(await store.get(economyPath('Mirage'))).toBeUndefined();
    expect(await getJson(store, economyPath('Standard'))).toBeDefined();
    expect(economyExitCode(summary)).toBe(1);
  });
});

describe('EconomyCollector for PoE2', () => {
  const collect = (http: Parameters<typeof makeCollector>[0], store: MemoryObjectStore) =>
    makeCollector(http, store, { game: 'poe2', leagues: ['Dawn', 'Standard'] }).runOnce();
  /** What poe.ninja answers for a league or a type it has nothing for. */
  const nothing = { status: 200, headers: {}, body: '{"core":{},"lines":[],"items":[]}' };

  it('caches the PoE2 categories and leaves a league without prices after one request', async () => {
    const { http, requests } = makeHttp((req) =>
      req.url.includes('league=Standard') ? nothing : undefined,
    );
    const store = new MemoryObjectStore();
    const summary = await collect(http, store);

    const file = await getJson<EconomySnapshotFile>(store, economyPath('Dawn'));
    expect(file).toMatchObject({ game: 'poe2', league: 'Dawn' });
    const [exchange, stash] = POE2_ECONOMY_ENDPOINTS;
    expect(Object.keys(file!.categories.exchange)).toEqual(exchange!.types);
    expect(Object.keys(file!.categories.stashItem)).toEqual(stash!.types);
    expect(file!.categories.stashCurrency).toEqual({});
    expect(requests.every((req) => req.url.startsWith(`${BASE}/poe2/api/economy/`))).toBe(true);
    expect(requests.filter((req) => req.url.includes('league=Standard'))).toHaveLength(1);
    expect(store.keys()).toEqual([economyPath('Dawn'), ECONOMY_INDEX_PATH]);
    expect(await getJson<EconomyIndexFile>(store, ECONOMY_INDEX_PATH)).toEqual({
      schemaVersion: ECONOMY_SCHEMA_VERSION,
      game: 'poe2',
      leagues: [{ league: 'Dawn', fetchedAt: file!.fetchedAt }],
    });
    expect(economyExitCode(summary)).toBe(0);
  });

  it('keeps a failed league in the index with the time of its last good file', async () => {
    const store = new MemoryObjectStore();
    await collect(makeHttp().http, store);
    const before = (await getJson<EconomyIndexFile>(store, ECONOMY_INDEX_PATH))!.leagues;
    const { http } = makeHttp((req) =>
      req.url.includes('league=Dawn&type=Runes')
        ? { status: 404, headers: {}, body: '' }
        : undefined,
    );
    await makeCollector(http, store, { game: 'poe2', leagues: ['Dawn', 'New'] }).runOnce();
    const after = (await getJson<EconomyIndexFile>(store, ECONOMY_INDEX_PATH))!.leagues;
    expect(after).toEqual([before[0], { league: 'New', fetchedAt: expect.any(String) }]);
  });

  it('keeps an empty category of a league that has prices', async () => {
    const { http } = makeHttp((req) => (req.url.includes('type=Verisium') ? nothing : undefined));
    const summary = await collect(http, new MemoryObjectStore());
    expect(summary.leagues.map((l) => l.written)).toEqual([true, true]);
  });

  it('does not take a league for empty when its currency request failed', async () => {
    const { http } = makeHttp((req) => {
      if (req.url.includes('league=Standard&type=Currency')) {
        return { status: 404, headers: {}, body: '' };
      }
      return req.url.includes('type=Fragments') ? nothing : undefined;
    });
    const summary = await collect(http, new MemoryObjectStore());
    expect(summary.leagues[1]!.failures).toHaveLength(1);
    expect(economyExitCode(summary)).toBe(1);
  });

  it('fails when no league has prices, or when the only failure hides behind an empty one', async () => {
    const allEmpty = await collect(makeHttp(() => nothing).http, new MemoryObjectStore());
    expect(economyExitCode(allEmpty)).toBe(1);
    const { http } = makeHttp((req) =>
      req.url.includes('league=Standard') ? nothing : { status: 500, headers: {}, body: '' },
    );
    expect(economyExitCode(await collect(http, new MemoryObjectStore()))).toBe(1);
  });
});

describe('fetchTrackedLeagues', () => {
  /** Fake index: records the request, serves a canned response. */
  function makeIndexHttp(res: HttpResponse) {
    const requests: HttpRequest[] = [];
    const http = (req: HttpRequest): Promise<HttpResponse> => {
      requests.push(req);
      return Promise.resolve(res);
    };
    return { http, requests };
  }

  const index = JSON.stringify([
    { id: 'Allflame', name: 'Allflame' },
    { id: 'Hardcore Allflame', name: 'Hardcore Allflame' },
    { id: 'Standard', name: 'Standard' },
    { id: 'Hardcore', name: 'Hardcore' },
  ]);

  it('reads the league ids from the index, with the identifiable User-Agent', async () => {
    const { http, requests } = makeIndexHttp({ status: 200, headers: {}, body: index });

    const leagues = await fetchTrackedLeagues(
      { userAgent: UA, game: 'poe1', baseUrl: BASE },
      { http },
    );

    expect(leagues).toEqual(['Allflame', 'Hardcore Allflame', 'Standard', 'Hardcore']);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(`${BASE}/poe1/api/economy/leagues`);
    expect(requests[0]!.headers['user-agent']).toBe(UA);
  });

  it('ignores entries without a usable id rather than emitting undefined', async () => {
    const body = JSON.stringify([{ id: 'Standard' }, { name: 'no id' }, { id: '' }, 'bare', null]);
    const { http } = makeIndexHttp({ status: 200, headers: {}, body });

    expect(
      await fetchTrackedLeagues({ userAgent: UA, game: 'poe1', baseUrl: BASE }, { http }),
    ).toEqual(['Standard']);
  });

  // Every unusable response throws: a wrong league set must fail the run (and
  // fire its alert), never silently narrow or widen coverage.
  it('throws on a non-200 response', async () => {
    const { http } = makeIndexHttp({ status: 503, headers: {}, body: 'upstream down' });
    await expect(
      fetchTrackedLeagues({ userAgent: UA, game: 'poe1', baseUrl: BASE }, { http }),
    ).rejects.toThrow(/HTTP 503/);
  });

  it('throws on invalid JSON', async () => {
    const { http } = makeIndexHttp({ status: 200, headers: {}, body: '<html>' });
    await expect(
      fetchTrackedLeagues({ userAgent: UA, game: 'poe1', baseUrl: BASE }, { http }),
    ).rejects.toThrow(/invalid JSON/);
  });

  it('throws on a non-array body', async () => {
    const { http } = makeIndexHttp({ status: 200, headers: {}, body: '{"leagues":[]}' });
    await expect(
      fetchTrackedLeagues({ userAgent: UA, game: 'poe1', baseUrl: BASE }, { http }),
    ).rejects.toThrow(/non-array/);
  });

  it('throws on an index with no usable ids', async () => {
    const { http } = makeIndexHttp({ status: 200, headers: {}, body: '[]' });
    await expect(
      fetchTrackedLeagues({ userAgent: UA, game: 'poe1', baseUrl: BASE }, { http }),
    ).rejects.toThrow(/no league ids/);
  });
});
