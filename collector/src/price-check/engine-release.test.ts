import { describe, expect, it } from 'vitest';
import { getJson, MemoryObjectStore, putJson } from '../checkpoint/object-store.js';
import { FakeClock } from '../rate-limit/clock.js';
import {
  BUILDER_VERSION,
  isEngineCurrent,
  publishEngine,
  tradeDataForBuild,
} from './engine-release.js';
import { ENGINE_POINTER, sha256Of } from './engine.js';

const bytes = (text: string) => new TextEncoder().encode(text);
const clock = new FakeClock(0);

describe('publishEngine', () => {
  it('stores the file, moves the pointer and keeps the engine before', async () => {
    const store = new MemoryObjectStore();
    for (const patch of [1, 2, 3]) {
      expect(await isEngineCurrent(`v1.0.${patch}`, { store })).toBe(false);
      await publishEngine(`v1.0.${patch}`, bytes(`engine ${patch}`), { store, clock });
      expect(await isEngineCurrent(`v1.0.${patch}`, { store })).toBe(true);
    }
    expect(store.keys().sort()).toEqual([
      `price-checks/engine/1.0.2-${BUILDER_VERSION}.cjs`,
      `price-checks/engine/1.0.3-${BUILDER_VERSION}.cjs`,
      ENGINE_POINTER,
    ]);
    expect(await getJson(store, ENGINE_POINTER)).toEqual({
      version: '1.0.3',
      key: `price-checks/engine/1.0.3-${BUILDER_VERSION}.cjs`,
      sha256: sha256Of(bytes('engine 3')),
      builtAt: '1970-01-01T00:00:00.000Z',
      builder: BUILDER_VERSION,
    });
  });

  it('builds again after a change of the builder', async () => {
    const store = new MemoryObjectStore();
    await putJson(store, ENGINE_POINTER, { version: '1.0.1', builder: BUILDER_VERSION - 1 });
    expect(await isEngineCurrent('v1.0.1', { store })).toBe(false);
  });

  it('takes nothing else than the tag of a release', async () => {
    const store = new MemoryObjectStore();
    for (const tag of ['', '1.0.1', 'v1.0', 'v1.0.1-beta', 'v1.0.1\nx', 'v1.0.1/../x']) {
      await expect(publishEngine(tag, bytes('x'), { store, clock })).rejects.toThrow(/unusual tag/);
    }
    await expect(publishEngine('v1.0.1', bytes(''), { store, clock })).rejects.toThrow(/empty/);
    expect(store.keys()).toEqual([]);
  });
});

describe('tradeDataForBuild', () => {
  const STATS = '{"result":[{"id":"explicit","entries":[{"id":"a","text":"b"}]}]}';
  const ITEMS = '{"result":[{"id":"armour","entries":[{"type":"Divine Crown"}]}]}';

  it('asks the site for the items only', async () => {
    const store = new MemoryObjectStore();
    await store.put('trade/stats.json', bytes(STATS));
    const urls: string[] = [];
    const answer = (status: number, body: string) =>
      tradeDataForBuild(
        { userAgent: 'test/1' },
        {
          store,
          http: async ({ url }) => {
            urls.push(url);
            return { status, body, headers: {} };
          },
        },
      );
    expect(await answer(200, ITEMS)).toEqual({ items: bytes(ITEMS), stats: bytes(STATS) });
    expect(urls).toEqual(['https://pathofexile2.com/api/trade/data/items']);
    await expect(answer(403, '')).rejects.toThrow(/HTTP 403/);
    await expect(answer(200, '{"result":[]}')).rejects.toThrow();
  });
});
