import { describe, expect, it } from 'vitest';
import { MemoryObjectStore, prefixedStore, putJson } from '../checkpoint/object-store.js';
import { CONTROLS_KEY } from '../ops/controls.js';
import { FakeClock } from '../rate-limit/clock.js';
import type { HttpClient, HttpRequest, HttpResponse } from '../sources/types.js';
import { collectTradeLists, type TradeListsConfig } from './trade-lists.js';

/** Trimmed from the site's answers of 2026-12-24. The odd spacing must survive. */
const FILTERS =
  '{"result": [{"id":"status_filters","filters":[{"id":"status","option":{"options":[{"id":"any","text":"Any"}]}}]},' +
  '{"id":"type_filters","title":"Type Filters","filters":[{"id":"ilvl","text":"Item Level","minMax":true}]}]}\n';
const STATS =
  '{"result":[{"id":"explicit","label":"Explicit","entries":[' +
  '{"id":"explicit.stat_1","text":"Grants Mjölner’s Skill","type":"explicit"},' +
  '{"id":"explicit.stat_2","text":"+# to maximum Life","type":"explicit"}]}]}';

const FILTERS_KEY = 'poe2/trade/filters.json';
const STATS_KEY = 'poe2/trade/stats.json';

const ok = (body: string, headers: Record<string, string> = {}): HttpResponse => ({
  status: 200,
  headers,
  body,
});

/** `count` stats in one group. */
const statsOf = (count: number): string =>
  JSON.stringify({
    result: [
      { id: 'g', entries: Array.from({ length: count }, (_, i) => ({ id: `s${i}`, text: 't' })) },
    ],
  });

/** Answers in order; an Error is a failed connection. */
function setup(...answers: (HttpResponse | Error)[]) {
  const bucket = new MemoryObjectStore();
  const clock = new FakeClock(0);
  const requests: (HttpRequest & { at: number })[] = [];
  const http: HttpClient = async (request) => {
    requests.push({ ...request, at: clock.now() });
    const answer = answers[requests.length - 1];
    if (answer === undefined) throw new Error('unexpected request');
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const run = (config: Partial<TradeListsConfig> = {}) =>
    collectTradeLists(
      { game: 'poe2', scheduled: false, userAgent: 'test/1', ...config },
      { clock, http, bucket, store: prefixedStore(bucket, 'poe2/'), log: () => {} },
    );
  const text = async (key: string) => {
    const bytes = await bucket.get(key);
    return bytes && new TextDecoder().decode(bytes);
  };
  const seed = (key: string, body: string) => bucket.put(key, new TextEncoder().encode(body));
  return { bucket, requests, run, text, seed };
}

describe('collectTradeLists', () => {
  it('asks for one list after the other and stores both answers unchanged', async () => {
    const limits = {
      'x-rate-limit-rules': 'Ip',
      'x-rate-limit-ip': '5:10:60',
      'x-rate-limit-ip-state': '1:10:0',
    };
    const { requests, run, text } = setup(ok(FILTERS, limits), ok(STATS));
    expect(await run()).toEqual({ paused: false, filters: 2, stats: 2 });

    const headers = { 'user-agent': 'test/1', accept: 'application/json' };
    expect(requests).toEqual([
      { url: 'https://pathofexile2.com/api/trade/data/filters', headers, at: 0 },
      { url: 'https://pathofexile2.com/api/trade/data/stats', headers, at: 5_000 },
    ]);
    expect(await text(FILTERS_KEY)).toBe(FILTERS);
    expect(await text(STATS_KEY)).toBe(STATS);
  });

  it('refuses PoE1 before any request', async () => {
    const { requests, run } = setup();
    await expect(run({ game: 'poe1' })).rejects.toThrow(/PoE2 only/);
    expect(requests).toHaveLength(0);
  });

  const filtersWith = (group: unknown): string => JSON.stringify({ result: [group] });
  const refusals: [string, HttpResponse | Error, RegExp][] = [
    ['a redirect', { status: 302, headers: {}, body: '' }, /filters: HTTP 302$/],
    ['a 403', { status: 403, headers: {}, body: FILTERS }, /HTTP 403$/],
    ['a 429', { status: 429, headers: { 'retry-after': '60' }, body: '' }, /429, Retry-After: 60/],
    [
      'a failed connection',
      new TypeError('fetch failed', { cause: new Error('ECONNRESET') }),
      /no answer: fetch failed \(ECONNRESET\)/,
    ],
    ['HTML', ok('<!doctype html>'), /bad answer/],
    ['null', ok('null'), /"result"/],
    ['an empty result', ok('{"result":[]}'), /"result"/],
    ['a group without id', ok(filtersWith({ filters: [{ id: 'a' }] })), /result\[0\] has no id/],
    ['a group without filters', ok(filtersWith({ id: 'g' })), /filters must be an array/],
    ['a filter without id', ok(filtersWith({ id: 'g', filters: [{}] })), /filters\[0\] has no id/],
    ['no filter at all', ok(filtersWith({ id: 'g', filters: [] })), /no entries/],
  ];
  it.each(refusals)('stops after %s', async (_name, answer, message) => {
    const { bucket, requests, run } = setup(answer);
    await expect(run()).rejects.toThrow(message);
    expect(requests).toHaveLength(1);
    expect(bucket.keys()).toEqual([]);
  });

  const rules = { 'x-rate-limit-rules': 'Ip', 'x-rate-limit-ip': '5:10:60' };
  it.each([
    ['an active penalty', { ...rules, 'x-rate-limit-ip-state': '1:10:30' }],
    ['no request left', { ...rules, 'x-rate-limit-ip-state': '5:10:0' }],
    ['a Retry-After', { 'retry-after': '30' }],
  ])('sends no second request after %s', async (_name, headers) => {
    const { bucket, requests, run } = setup(ok(FILTERS, headers));
    await expect(run()).rejects.toThrow(/no second request/);
    expect(requests).toHaveLength(1);
    expect(bucket.keys()).toEqual([]);
  });

  it.each([
    ['is refused', { status: 503, headers: {}, body: '' }, /stats: HTTP 503/],
    ['has an entry without text', ok('{"result":[{"id":"g","entries":[{"id":"a"}]}]}'), /no text/],
  ])('keeps both files when the second list %s', async (_name, answer, message) => {
    const { requests, run, text, seed } = setup(ok(FILTERS), answer);
    const oldFilters = '{"result":[{"id":"old","filters":[{"id":"a"}]}]}';
    await seed(FILTERS_KEY, oldFilters);
    await seed(STATS_KEY, statsOf(1));
    await expect(run()).rejects.toThrow(message);
    expect(requests).toHaveLength(2);
    expect(await text(FILTERS_KEY)).toBe(oldFilters);
    expect(await text(STATS_KEY)).toBe(statsOf(1));
  });

  it('refuses filters that lost more than half of their entries', async () => {
    const stored = JSON.stringify({
      result: [{ id: 'a', filters: Array.from({ length: 99 }, (_, i) => ({ id: `f${i}` })) }],
    });
    const { run, text, seed } = setup(ok(FILTERS), ok(statsOf(4)));
    await seed(FILTERS_KEY, stored);
    await expect(run()).rejects.toThrow(/delete poe2\/trade\/filters\.json/);
    expect(await text(FILTERS_KEY)).toBe(stored);
  });

  it('refuses a list that lost more than half of its entries', async () => {
    const { bucket, run, text, seed } = setup(ok(FILTERS), ok(statsOf(4)));
    await seed(STATS_KEY, statsOf(9));
    await expect(run()).rejects.toThrow(/only 4 entries, the stored list has 9/);
    expect(await text(STATS_KEY)).toBe(statsOf(9));
    expect(bucket.keys()).toEqual([STATS_KEY]);
  });

  it.each([
    ['has twice as many entries', statsOf(8)],
    ['is unreadable', '{"result"'],
  ])('replaces a stored list that %s', async (_name, stored) => {
    const { run, text, seed } = setup(ok(FILTERS), ok(statsOf(4)));
    await seed(STATS_KEY, stored);
    expect(await run()).toMatchObject({ stats: 4 });
    expect(await text(STATS_KEY)).toBe(statsOf(4));
  });
});

describe('the pause switch', () => {
  const controls = (paused: unknown) => ({
    workers: { 'poe2.trade-lists': { paused, at: '2026-12-24T00:00:00.000Z', by: 'someone' } },
  });

  it('stops a scheduled run before any request', async () => {
    const { bucket, requests, run } = setup();
    await putJson(bucket, CONTROLS_KEY, controls(true));
    expect(await run({ scheduled: true })).toEqual({ paused: true });
    expect(requests).toHaveLength(0);
    expect(bucket.keys()).toEqual([CONTROLS_KEY]);
  });

  it.each([
    ['a manual run', controls(true), false],
    ['a scheduled run that is not paused', controls(false), true],
    ['a scheduled run when only others are paused', { workers: { x: { paused: true } } }, true],
    ['a scheduled run without the file', undefined, true],
  ])('lets %s through', async (_name, doc, scheduled) => {
    const { bucket, requests, run } = setup(ok(FILTERS), ok(STATS));
    if (doc) await putJson(bucket, CONTROLS_KEY, doc);
    expect(await run({ scheduled })).toMatchObject({ paused: false });
    expect(requests).toHaveLength(2);
  });

  it.each(['{', 'null', '{}', JSON.stringify(controls('yes'))])(
    'fails a scheduled run without a request when the file is %s',
    async (body) => {
      const { requests, run, seed } = setup();
      await seed(CONTROLS_KEY, body);
      await expect(run({ scheduled: true })).rejects.toThrow();
      expect(requests).toHaveLength(0);
    },
  );
});
