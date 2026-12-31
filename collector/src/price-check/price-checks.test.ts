import { describe, expect, it, vi } from 'vitest';
import { getJson, MemoryObjectStore, putJson } from '../checkpoint/object-store.js';
import { FakeClock } from '../rate-limit/clock.js';
import type { HttpRequest, HttpResponse } from '../sources/types.js';
import type { EngineAnswer, EngineInput, EngineSearch } from './engine.js';
import { basePricesKey, type BasePrices } from './base-prices.js';
import { runPriceChecks } from './price-checks.js';
import type { RuleAction } from './pricing-rules.js';
import { PublicError, withPublicErrors } from './public-error.js';
import type { CheckResult } from './queue.js';

const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const idAt = (minutesAgo: number): string =>
  `${9_999_999_999_999 - (NOW - minutesAgo * 60_000)}-0123abcd`;
const queueKey = (id: string) => `price-checks/queue/${id}.json`;
const resultKey = (id: string) => `price-checks/results/${id}.json`;

const SEARCH = {
  query: { query: { type: 'Secret Bow' } },
  filters: [],
  unknownMods: ['Secret mod'],
};
const FOUND = { id: 'abc', total: 57, result: Array.from({ length: 30 }, (_, i) => `hash${i}`) };
const LISTINGS = {
  result: [
    {
      id: 'hash0',
      listing: { price: { amount: 3, currency: 'exalted' }, account: { name: 'SecretSeller' } },
    },
    null, // sold meanwhile
    {
      id: 'hash2',
      listing: { price: { amount: 5, currency: 'exalted' }, account: { name: 'Other' } },
    },
  ],
};

const json = (body: unknown, headers: Record<string, string> = {}, status = 200): HttpResponse => ({
  status,
  headers,
  body: JSON.stringify(body),
});
const limits = (state: string) => ({
  'x-rate-limit-rules': 'Ip',
  'x-rate-limit-ip': '5:10:60,15:60:300',
  'x-rate-limit-ip-state': state,
});

/** Answers in order; an Error is a failed connection. */
function setup(...answers: (HttpResponse | Error)[]) {
  const store = new MemoryObjectStore();
  const clock = new FakeClock(NOW);
  const requests: (HttpRequest & { at: number })[] = [];
  const logs: string[] = [];
  let read = async (): Promise<EngineAnswer> => ({ ok: true, search: SEARCH, ninja: null });
  const inputs: EngineInput[] = [];
  let loaded = 0;
  let engineThere = true;
  let onRequest = (): unknown => undefined;
  const dispose = vi.fn(async () => {});
  return {
    store,
    clock,
    requests,
    logs,
    inputs,
    dispose,
    loaded: () => loaded,
    noEngine: () => (engineThere = false),
    during: (action: () => unknown) => (onRequest = action),
    engineSays: (answer: EngineAnswer) => (read = async () => answer),
    queue: async (id: string, change: object = {}) => {
      const check = {
        id,
        queuedAt: '2026-12-29T11:00:00.000Z',
        by: 'secret@example.com',
        source: { kind: 'web', agentName: 'Secret PC' },
        league: 'Secret League',
        name: 'Secret Name',
        text: 'Secret text',
        ...change,
      };
      await putJson(store, queueKey(id), check);
    },
    result: (id: string) => getJson<CheckResult>(store, resultKey(id)),
    summary: async (id: string) =>
      JSON.parse(decodeURIComponent((await store.metadata(resultKey(id)))!['summary']!)) as object,
    run: () =>
      runPriceChecks(
        { userAgent: 'test/1' },
        {
          clock,
          store,
          http: async (request) => {
            requests.push({ ...request, at: (clock.now() - NOW) / 1000 });
            await onRequest();
            const answer = answers[requests.length - 1];
            if (answer === undefined) throw new Error('unexpected request');
            if (answer instanceof Error) throw answer;
            return answer;
          },
          log: (message) => logs.push(message),
          loadEngine: async () => {
            if (!engineThere) throw new PublicError('no price engine');
            loaded += 1;
            return { version: '1.0.104', read: (input) => (inputs.push(input), read()), dispose };
          },
        },
      ),
  };
}

describe('runPriceChecks', () => {
  it('searches, takes the ten cheapest, stores the result and removes the check', async () => {
    const t = setup(json(FOUND), json(LISTINGS));
    const id = idAt(60);
    await t.queue(id);
    expect(await t.run()).toEqual({ done: 1, failed: 0, waiting: 0, stopReason: 'empty' });

    expect(t.requests).toEqual([
      {
        url: 'https://pathofexile2.com/api/trade/search/poe2/Secret%20League',
        headers: {
          'user-agent': 'test/1',
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify(SEARCH.query),
        timeoutMillis: 30_000,
        at: 0,
      },
      {
        url: `https://pathofexile2.com/api/trade/fetch/${FOUND.result.slice(0, 10).join(',')}?query=abc`,
        headers: { 'user-agent': 'test/1', accept: 'application/json' },
        timeoutMillis: 30_000,
        at: 0,
      },
    ]);
    expect(t.store.keys()).toEqual([resultKey(id)]);
    expect(await t.result(id)).toEqual({
      id,
      queuedAt: '2026-12-29T11:00:00.000Z',
      by: 'secret@example.com',
      source: { kind: 'web', agentName: 'Secret PC' },
      league: 'Secret League',
      name: 'Secret Name',
      text: 'Secret text',
      checkedAt: '2026-12-29T12:00:00.000Z',
      status: 'done',
      error: null,
      engine: '1.0.104',
      search: SEARCH,
      rules: null,
      response: { searchId: 'abc', total: 57, listings: [LISTINGS.result[0], LISTINGS.result[2]] },
      minimum: { amount: 3, currency: 'exalted' },
      price: { amount: 4, currency: 'exalted', sellers: 2, agreed: false },
      estimate: null,
    });
    expect(await t.summary(id)).toEqual({
      n: 'Secret Name',
      l: 'Secret League',
      q: '2026-12-29T11:00:00.000Z',
      s: 'web',
      a: 'Secret PC',
      st: 'done',
      c: '2026-12-29T12:00:00.000Z',
      t: 57,
      p: [4, 'exalted', 2, 0],
      m: [3, 'exalted'],
    });
    expect(t.dispose).toHaveBeenCalledOnce();
  });

  it('leaves out the listings of one account for the prices only', async () => {
    const id = idAt(60);
    const by = (name: string, amount: number) => ({
      id: name,
      listing: { price: { amount, currency: 'exalted' }, account: { name } },
      item: {},
    });
    const result = [by('Seller#1', 1), by('Other#2', 8)];
    const t = setup(json(FOUND), json({ result }));
    await t.queue(id, { excludeSeller: 'seller#1' });
    await t.run();
    expect(await t.result(id)).toMatchObject({
      excludeSeller: 'seller#1',
      response: { listings: result },
      minimum: { amount: 8, currency: 'exalted' },
      price: { amount: 8, sellers: 1, agreed: false },
    });
    expect(t.logs.join()).not.toContain('eller');
  });

  describe('with pricing rules', () => {
    const rule = { label: 'Secret rule', tradeStatIds: ['explicit.stat_1'], action: 'ignore' };
    const base = (n: number, change: object = {}) => ({
      id: `base-${n}`,
      name: `Secret base ${n}`,
      baseNames: ['Secret Ring'],
      itemLevelMin: 1,
      itemLevelMax: 100,
      rules: n === 1 ? [rule] : [],
      ...change,
    });
    const rules = {
      bases: [1, 2, 3, 4].map((n) => ({ id: `base-${n}`, name: `Secret base ${n}` })),
      applied: [{ label: 'Secret rule', action: 'ignore' as const }],
      notApplied: [],
      mods: [{ label: 'Secret mod', tradeStatIds: ['explicit.stat_1'], problem: null }],
    };

    it('hands them to the engine and stores what became of them', async () => {
      const t = setup(json(FOUND), json(LISTINGS), json({}, {}, 400));
      t.engineSays({ ok: true, search: SEARCH, ninja: null, rules });
      const bases = [base(1), base(2)];
      await t.queue(idAt(2), { bases: bases.map((entry) => ({ ...entry, more: 1 })) });
      await t.queue(idAt(1), { bases });
      await t.run();
      // Nothing else of the check, such as who queued it.
      expect(t.inputs[0]).toEqual({ text: 'Secret text', league: 'Secret League', bases });
      expect(await t.result(idAt(2))).toMatchObject({ status: 'done', bases, rules });
      expect(await t.summary(idAt(2))).toMatchObject({ r: 1, o: ['base-1', 'base-2', 'base-3'] });
      // Also when the trade site did not answer.
      expect(await t.result(idAt(1))).toMatchObject({ status: 'failed', rules });
      expect(t.logs.join()).not.toMatch(/secret/i);
    });

    it('takes every action, also for what a waystone says about itself', async () => {
      const t = setup(json(FOUND), json(LISTINGS));
      const all = ['ignore', 'anyValue', 'include'].map((action, n) => ({
        label: `Secret rule ${n}`,
        tradeStatIds: ['map_filters.map_iir'],
        action,
      }));
      const became = {
        ...rules,
        applied: all.map(({ label, action }) => ({ label, action: action as RuleAction })),
      };
      t.engineSays({ ok: true, search: SEARCH, ninja: null, rules: became });
      const bases = [base(1, { rules: all })];
      await t.queue(idAt(1), { bases });
      await t.run();
      expect(t.inputs[0]).toMatchObject({ bases });
      expect(await t.result(idAt(1))).toMatchObject({ status: 'done', rules: became });
    });

    it('leaves them out of the summary when there is nothing to say', async () => {
      const t = setup(json(FOUND), json(LISTINGS));
      const nothing = { bases: [], applied: [], notApplied: [], mods: [] };
      t.engineSays({ ok: true, search: SEARCH, ninja: null, rules: nothing });
      await t.queue(idAt(1), { bases: [base(1)] });
      await t.run();
      expect(await t.result(idAt(1))).toMatchObject({ rules: nothing });
      const summary = await t.summary(idAt(1));
      expect(summary).not.toHaveProperty('r');
      expect(summary).not.toHaveProperty('o');
    });

    it('keeps the summary within the limit of the metadata', async () => {
      const t = setup(json(FOUND), json(LISTINGS));
      const long = [1, 2, 3].map((n) => base(n, { id: `${n}`.repeat(64) }));
      t.engineSays({ ok: true, search: SEARCH, ninja: null, rules: { ...rules, bases: long } });
      await t.queue(idAt(1), { bases: long, name: 'ż'.repeat(100), league: 'ż'.repeat(60) });
      await t.run();
      const { summary } = (await t.store.metadata(resultKey(idAt(1))))!;
      expect(summary!.length).toBeLessThanOrEqual(1_800);
      expect(await t.summary(idAt(1))).toMatchObject({ r: 1, o: long.map(({ id }) => id) });
    });

    it.each([
      ['no list', { a: 1 }],
      ['a base without item levels', [base(1, { itemLevelMin: undefined })]],
      ['an id that is no id', [base(1, { id: 'a b' })]],
      ['an unknown action', [base(1, { rules: [{ ...rule, action: 'double' }] })]],
      ['a rule without stats', [base(1, { rules: [{ ...rule, tradeStatIds: [] }] })]],
      ['too many stats', [base(1, { rules: [{ ...rule, tradeStatIds: Array(11).fill('a.b') }] })]],
      ['too many rules', [base(1, { rules: Array(51).fill(rule) })]],
      ['too many bases', [...Array.from({ length: 20 }, () => base(2)), base(1)]],
    ])('fails without a search when they cannot be read: %s', async (_, bases) => {
      const t = setup();
      await t.queue(idAt(1), { bases });
      expect(await t.run()).toMatchObject({ failed: 1, stopReason: 'empty' });
      const result = await t.result(idAt(1));
      expect(result).toMatchObject({
        status: 'failed',
        error: 'The pricing rules of this check are not usable',
        rules: null,
      });
      expect(result).not.toHaveProperty('problem');
      expect(t.inputs).toEqual([]);
    });

    it('goes on without bases that cannot be read when they have no rules', async () => {
      const t = setup(json(FOUND), json(LISTINGS));
      const many = Array.from({ length: 22 }, () => base(2));
      await t.queue(idAt(1), { bases: [base(2, { name: 1 }), ...many] });
      await t.run();
      expect(t.inputs[0]!.bases).toEqual(many.slice(0, 20));
      expect(await t.result(idAt(1))).toMatchObject({ status: 'done', rules: null });
    });

    it('has none for a check with its own search', async () => {
      const t = setup(json(FOUND), json(LISTINGS));
      await t.queue(idAt(1), { search: SEARCH, bases: [base(1)] });
      await t.run();
      const result = await t.result(idAt(1));
      expect(result).toMatchObject({ status: 'done', rules: null });
      expect(result).not.toHaveProperty('bases');
    });
  });

  it('values the listings with the published rates of the league, and adds an estimate', async () => {
    const t = setup(json(FOUND), json(LISTINGS), json({}, {}, 400));
    t.engineSays({
      ok: true,
      search: SEARCH,
      ninja: { ns: 'UNIQUE', name: 'Secret Bow', variant: 'Bow' },
    });
    const core = { primary: 'divine', rates: { exalted: 2 } };
    await putJson(t.store, 'economy/Secret%20League.json', {
      categories: {
        exchange: { Currency: { core } },
        stashItem: {
          UniqueWeapons: {
            core,
            lines: [{ name: 'Secret Bow', baseType: 'Bow', primaryValue: 7.01 }],
          },
        },
      },
    });
    await t.queue(idAt(2));
    await t.queue(idAt(1));
    await t.run();
    const estimate = { amount: 7, currency: 'divine' };
    expect(await t.result(idAt(2))).toMatchObject({
      minimum: { amount: 3, currency: 'exalted' },
      price: { amount: 2, currency: 'divine', sellers: 2, agreed: false },
      estimate,
    });
    expect(await t.summary(idAt(2))).toMatchObject({ p: [2, 'divine', 2, 0], g: [7, 'divine'] });
    // It does not need the trade site.
    expect(await t.result(idAt(1))).toMatchObject({
      status: 'failed',
      minimum: null,
      price: null,
      estimate,
    });
  });

  it('takes the oldest first, loads the engine once and stops at an empty queue', async () => {
    const nothing = json({ id: 'n', total: 0, result: [] });
    const t = setup(nothing, nothing);
    await t.queue(idAt(1), { league: 'new' });
    await t.queue(idAt(9), { league: 'old' });
    expect((await t.run()).done).toBe(2);
    expect(t.requests.map(({ url }) => url.split('/').at(-1))).toEqual(['old', 'new']);
    expect(t.loaded()).toBe(1);
    expect(await t.result(idAt(1))).toMatchObject({
      status: 'done',
      response: { searchId: 'n', total: 0, listings: [] },
      price: null,
    });

    const empty = setup();
    expect((await empty.run()).stopReason).toBe('empty');
    expect(empty.loaded()).toBe(0);
  });

  it('only removes a check that has a result', async () => {
    const t = setup();
    await t.queue(idAt(1));
    await putJson(t.store, resultKey(idAt(1)), { kept: true });
    expect(await t.run()).toMatchObject({ done: 0, failed: 0, waiting: 0 });
    expect(await t.result(idAt(1))).toEqual({ kept: true });
    expect(t.requests).toHaveLength(0);
  });

  it('fails without a request: unreadable for EE2, expired, or no check at all', async () => {
    const t = setup();
    t.engineSays({ ok: false, error: 'Exiled Exchange 2 does not know this item' });
    await t.queue(idAt(1));
    await t.queue(idAt(24 * 60 + 1));
    await t.store.put(queueKey(idAt(5)), new TextEncoder().encode('{"text": Secret'));
    expect(await t.run()).toMatchObject({ failed: 3, waiting: 0 });
    expect(await t.result(idAt(1))).toMatchObject({
      status: 'failed',
      error: 'Exiled Exchange 2 does not know this item',
      search: null,
      response: null,
      price: null,
    });
    expect((await t.result(idAt(24 * 60 + 1)))!.error).toBe('expired');
    expect(await t.result(idAt(5))).toMatchObject({ status: 'failed', name: 'Unknown item' });
    expect(await t.summary(idAt(5))).toMatchObject({ n: 'Unknown item', st: 'failed' });
  });

  it('expires a check without an engine', async () => {
    const t = setup();
    t.noEngine();
    await t.queue(idAt(24 * 60 + 1));
    expect(await t.run()).toMatchObject({ failed: 1, waiting: 0 });
    expect(await t.result(idAt(24 * 60 + 1))).toMatchObject({ error: 'expired', engine: null });
    // This one can wait for an engine.
    await t.queue(idAt(1));
    await expect(t.run()).rejects.toThrow('no price engine');
    expect(t.store.keys()).toContain(queueKey(idAt(1)));
  });

  describe('with a search of its own', () => {
    const LIST = basePricesKey('Secret League', 'b-1');
    const own = {
      text: '',
      search: { query: { query: { type: 'Secret Amulet' } }, filters: [], unknownMods: [] },
      target: { base: 'b-1', row: 'normal' },
    };

    it('runs that search without the engine and puts the price into the list', async () => {
      const t = setup(json(FOUND), json(LISTINGS));
      t.noEngine();
      await t.queue(idAt(1), own);
      expect(await t.run()).toMatchObject({ done: 1, stopReason: 'empty' });
      expect(t.requests[0]!.body).toBe(JSON.stringify(own.search.query));
      expect(await t.result(idAt(1))).toMatchObject({ ...own, engine: null, status: 'done' });
      const price = { amount: 4, currency: 'exalted', sellers: 2, agreed: false };
      expect(await getJson<BasePrices>(t.store, LIST)).toEqual({
        league: 'Secret League',
        base: 'b-1',
        rows: {
          normal: {
            checkId: idAt(1),
            checkedAt: '2026-12-29T12:00:00.000Z',
            status: 'done',
            error: null,
            total: 57,
            price,
            pricedAt: '2026-12-29T12:00:00.000Z',
          },
        },
      });
      expect(t.logs.join()).not.toMatch(/secret|b-1|normal/i);
    });

    it('keeps the last price and the other rows when nothing is found or the check fails', async () => {
      const t = setup(json({ id: 'n', total: 0, result: [] }), json({}, {}, 400));
      const old = { price: { amount: 9, currency: 'divine', sellers: 5 }, pricedAt: 'before' };
      await putJson(t.store, LIST, { rows: { normal: old, life: old, other: old } });
      await t.queue(idAt(2), own);
      await t.queue(idAt(1), { ...own, target: { base: 'b-1', row: 'life' } });
      await t.run();
      const { rows } = (await getJson<BasePrices>(t.store, LIST))!;
      expect(rows['normal']).toMatchObject({ ...old, status: 'done', total: 0, checkId: idAt(2) });
      expect(rows['life']).toMatchObject({ ...old, status: 'failed', total: null });
      expect(rows['life']!.error).not.toBeNull();
      expect(rows['other']).toEqual(old);
    });

    it('changes no list for a check that is taken back, or with a base that is no name', async () => {
      const t = setup(json(FOUND), json(LISTINGS), json(FOUND), json(LISTINGS));
      await t.queue(idAt(2), { ...own, target: { base: '../x', row: 'normal' } });
      await t.run();
      await t.queue(idAt(1), own);
      t.during(() => t.store.delete(queueKey(idAt(1))));
      await t.run();
      expect(t.store.keys()).toEqual([resultKey(idAt(2))]);
    });
  });

  it('stores nothing for a check that is taken back while it is worked on', async () => {
    const t = setup(json(FOUND), json(LISTINGS));
    await t.queue(idAt(1));
    t.during(() => t.store.delete(queueKey(idAt(1))));
    expect(await t.run()).toEqual({ done: 0, failed: 0, waiting: 0, stopReason: 'empty' });
    expect(t.store.keys()).toEqual([]);
  });

  it('stores a failed result when the outcome cannot be written', async () => {
    const unwritable = { min: 1n } as unknown as EngineSearch['filters'][number];
    const t = setup(json(FOUND), json(LISTINGS), json(FOUND), json(LISTINGS));
    t.engineSays({ ok: true, search: { ...SEARCH, filters: [unwritable] }, ninja: null });
    await t.queue(idAt(2));
    await t.queue(idAt(1));
    expect(await t.run()).toEqual({ done: 0, failed: 2, waiting: 0, stopReason: 'empty' });
    expect(await t.result(idAt(2))).toMatchObject({
      name: 'Secret Name',
      status: 'failed',
      error: expect.stringContaining('BigInt'),
      search: null,
      response: null,
    });
    expect(await t.summary(idAt(2))).toMatchObject({ st: 'failed' });
  });

  it('ends the run when the storage fails, and keeps the check', async () => {
    const t = setup(json(FOUND), json(LISTINGS));
    await t.queue(idAt(1));
    t.store.put = () => Promise.reject(new Error('down'));
    await expect(t.run()).rejects.toThrow('down');
    expect(t.store.keys()).toEqual([queueKey(idAt(1))]);
  });

  describe('limits', () => {
    it('goes on without a pause until a window is used up, then waits for that window', async () => {
      const t = setup(json(FOUND, limits('5:10:0,5:60:0')), json(LISTINGS));
      await t.queue(idAt(2));
      await t.queue(idAt(1), { league: 'next' });
      await t.run();
      expect(t.requests.map(({ at }) => at).slice(0, 3)).toEqual([0, 0, 10]);
      // The first result did not wait.
      expect((await t.result(idAt(2)))!.checkedAt).toBe('2026-12-29T12:00:00.000Z');
    });

    it('does not wait for listings when only the searches are used up', async () => {
      const t = setup(json(FOUND, limits('5:10:0,15:60:0')), json(LISTINGS), json(FOUND));
      await t.queue(idAt(1));
      await t.run();
      expect(t.requests.map(({ at }) => at)).toEqual([0, 0]);

      // Longer than a run, and the search that was answered still counts.
      const long = setup(json(FOUND, { 'retry-after': '3600' }), json(LISTINGS));
      await long.queue(idAt(2));
      await long.queue(idAt(1));
      expect(await long.run()).toEqual({ done: 1, failed: 0, waiting: 1, stopReason: 'limit' });
    });

    it('waits after a 429 and asks again', async () => {
      const t = setup(json({}, { 'retry-after': '42' }, 429), json(FOUND), json(LISTINGS));
      await t.queue(idAt(1));
      expect(await t.run()).toMatchObject({ done: 1, stopReason: 'empty' });
      expect(t.requests.map(({ at }) => at)).toEqual([0, 42, 42]);
    });

    it('ends the run when the wait is longer than that, and leaves the check in the queue', async () => {
      const t = setup(json({}, limits('15:60:1800'), 429));
      await t.queue(idAt(1));
      expect(await t.run()).toEqual({ done: 0, failed: 0, waiting: 1, stopReason: 'limit' });
      // Nothing is saved about it.
      expect(t.store.keys()).toEqual([queueKey(idAt(1))]);
    });

    it('waits a minute, but ends the run at once when it is more', async () => {
      for (const [seconds, done, stopReason] of [
        ['60', 2, 'empty'],
        ['61', 1, 'limit'],
      ] as const) {
        const none = { id: 'n', total: 0, result: [] };
        const t = setup(json(none, { 'retry-after': seconds }), json(none));
        await t.queue(idAt(2));
        await t.queue(idAt(1));
        expect(await t.run()).toEqual({ done, failed: 0, waiting: 2 - done, stopReason });
        expect(t.clock.now() - NOW).toBe(done === 2 ? 60_000 : 0);
      }
    });

    it('ends after 15 minutes', async () => {
      const slow = Array.from({ length: 40 }, () =>
        json({ id: 'n', total: 0, result: [] }, { 'retry-after': '60' }),
      );
      const t = setup(...slow);
      for (let i = 1; i <= 20; i += 1) await t.queue(idAt(i));
      // They begin after 0, 1, 2, … and 15 minutes.
      expect(await t.run()).toEqual({ done: 16, failed: 0, waiting: 4, stopReason: 'time' });
    });
  });

  it('ends after 30 checks, failed ones too, and the next run does the rest', async () => {
    const answers = Array.from({ length: 31 }, () => [json(FOUND), json(LISTINGS)]).flat();
    const t = setup(...answers);
    await t.queue(idAt(25 * 60));
    for (let i = 1; i <= 31; i += 1) await t.queue(idAt(i));
    expect(await t.run()).toEqual({ done: 29, failed: 1, waiting: 2, stopReason: 'count' });
    expect(await t.run()).toEqual({ done: 2, failed: 0, waiting: 0, stopReason: 'empty' });
  });

  it('is empty, not cut off, when the 30th check was the last', async () => {
    const t = setup(...Array.from({ length: 30 }, () => [json(FOUND), json(LISTINGS)]).flat());
    for (let i = 1; i <= 30; i += 1) await t.queue(idAt(i));
    expect(await t.run()).toEqual({ done: 30, failed: 0, waiting: 0, stopReason: 'empty' });
  });

  it('tries three times without an answer, then this check failed', async () => {
    const t = setup(new Error('Secret'), json({}, {}, 502), {
      status: 200,
      headers: {},
      body: '<html>',
    });
    await t.queue(idAt(1));
    expect(await t.run()).toMatchObject({ failed: 1, waiting: 0, stopReason: 'empty' });
    expect(t.requests.map(({ at }) => at)).toEqual([0, 5, 10]);
    expect(await t.result(idAt(1))).toMatchObject({
      status: 'failed',
      error: 'The trade site gave no usable answer in 3 tries (HTTP 200)',
      search: SEARCH,
    });
  });

  it('ends the run after a refusal', async () => {
    const t = setup(json({}, {}, 403));
    await t.queue(idAt(2));
    await t.queue(idAt(1));
    expect(await t.run()).toEqual({ done: 0, failed: 1, waiting: 1, stopReason: 'refused' });
    expect((await t.result(idAt(2)))!.error).toBe('The trade site refused the request (403)');
  });

  it('keeps the site’s message of any other 4xx, cut to fit into the summary', async () => {
    const message = '☠'.repeat(300);
    const t = setup(json({ error: { code: 2, message } }, {}, 400));
    await t.queue(idAt(1), { name: '弓'.repeat(100) });
    await t.run();
    expect((await t.result(idAt(1)))!.error).toContain(message);
    const { summary } = (await t.store.metadata(resultKey(idAt(1))))!;
    expect(summary!.length).toBeLessThanOrEqual(1_800);
    expect(summary).toMatch(/^[\x21-\x7e]+$/);
    expect(await t.summary(idAt(1))).toMatchObject({ e: expect.stringContaining('☠') });
  });

  it('logs nothing that is private', async () => {
    const t = setup(
      json(FOUND, limits('1:10:0,1:60:0')),
      json(LISTINGS),
      json({ error: { message: 'Secret message' } }, {}, 400),
      new Error('Secret connection'),
      json({}, {}, 403),
    );
    for (const minutes of [1, 2, 3]) await t.queue(idAt(minutes));
    const summary = await t.run();
    const log = [...t.logs, JSON.stringify(summary)].join('\n');
    expect(t.requests).toHaveLength(5);
    expect(log).toContain('search: HTTP 200; x-rate-limit-rules: Ip');
    expect(log).not.toMatch(/secret|exalted|hash|pathofexile/i);
  });
});

describe('withPublicErrors', () => {
  const messageOf = (err: Error) =>
    withPublicErrors(() => Promise.reject(err)).then(
      () => '',
      (caught: Error) => `${caught.stack} ${String(caught.cause)}`,
    );

  it('hides every message that was not written for everybody', async () => {
    let quoted: Error | undefined;
    try {
      JSON.parse('Secret');
    } catch (err) {
      quoted = err as Error;
    }
    expect(quoted!.message).toContain('Secret');
    expect(await messageOf(quoted!)).toContain('unexpected SyntaxError');
    expect(await messageOf(quoted!)).not.toContain('Secret');
    expect(await messageOf(Object.assign(new Error('x'), { name: 'Secret text' }))).not.toContain(
      'Secret',
    );
    expect(await messageOf(new PublicError('no engine'))).toContain('no engine');
  });
});
