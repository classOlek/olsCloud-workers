import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryObjectStore, putJson } from '../checkpoint/object-store.js';
import { ENGINE_POINTER, loadEngine, runEngine, sha256Of, type EngineInput } from './engine.js';

/** Runs `code` as the engine. `input` is what it got, `answer` ends it. */
const standIn = (code: string): string => `
  const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  const answer = (value) => process.stdout.write(JSON.stringify(value), () => process.exit(0));
  ${code}`;

function fileWith(code: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'engine-test-')), 'engine.cjs');
  writeFileSync(file, standIn(code));
  return file;
}
const INPUT = { text: 'Item Class: Bows', league: 'L' };
const run = (code: string, limit?: number) => runEngine(fileWith(code), INPUT, limit);

const CRASHED = { ok: false, error: 'Exiled Exchange 2 crashed or took too long' };
const UNUSABLE = { ok: false, error: 'Exiled Exchange 2 gave no usable answer' };

describe('runEngine', () => {
  it('hands over the item and takes the answer', async () => {
    const search = {
      query: { text: INPUT.text, league: INPUT.league },
      filters: [],
      unknownMods: [],
    };
    expect(
      await run('answer({ ok: true, search: { query: input, filters: [], unknownMods: [] } })'),
    ).toEqual({ ok: true, search, ninja: null, rules: null });
    expect(await run('answer({ ok: false, error: "no" })')).toEqual({ ok: false, error: 'no' });
  });

  it('takes the entry of poe.ninja only when it is one', async () => {
    const ninjaOf = async (value: unknown) => {
      const answer = await run(
        `answer({ ok: true, search: { query: {}, filters: [], unknownMods: [] }, ninja: ${JSON.stringify(value)} })`,
      );
      return answer.ok ? answer.ninja : answer;
    };
    const entry = { ns: 'UNIQUE', name: 'N', variant: 'V' };
    expect(await ninjaOf({ ...entry, more: 1 })).toEqual(entry);
    expect(await ninjaOf({ ns: 'ITEM', name: 'N' })).toEqual({
      ns: 'ITEM',
      name: 'N',
      variant: null,
    });
    for (const value of ['N', null, [], { ns: 'ITEM' }, { ...entry, variant: 1 }]) {
      expect(await ninjaOf(value)).toBeNull();
    }
  });

  it('gives it no environment, no files, no programs and, from Node 25 on, no network', async () => {
    process.env['ENGINE_TEST_SECRET'] = 'secret';
    const attempts = `
      const attempt = (f) => { try { f(); return 'allowed'; } catch (err) { return err.code; } };
      const files = attempt(() => require('node:fs').readFileSync('/etc/hostname'));
      const parent = attempt(() => require('node:fs').readFileSync('/proc/' + process.ppid + '/environ'));
      const programs = attempt(() => require('node:child_process').execSync('true'));
      const done = (network) =>
        answer({ ok: false, error: JSON.stringify([Object.keys(process.env), files, parent, programs, network]) });
      const socket = require('node:net').connect(9, '127.0.0.1');
      socket.on('connect', () => done('allowed')).on('error', (err) => done(err.code));`;
    const answer = await run(attempts);
    delete process.env['ENGINE_TEST_SECRET'];
    const denied = 'ERR_ACCESS_DENIED';
    const offline = process.allowedNodeEnvironmentFlags.has('--allow-net');
    const [environment, ...others] = JSON.parse(answer.ok ? '' : answer.error) as unknown[];
    expect(environment).toEqual([]);
    expect(others.slice(0, 3)).toEqual([denied, denied, denied]);
    if (offline) expect(others[3]).toBe(denied);
  });

  it('turns a crash, a hang and nonsense into an answer', async () => {
    expect(await run('throw new Error(input.text)')).toEqual(CRASHED);
    expect(await run('setInterval(() => {}, 1000)', 300)).toEqual(CRASHED);
    expect(await run('process.stdout.write("x".repeat(3_000_000))')).toEqual(CRASHED);
    expect(await run('process.stdout.write("hello")')).toEqual(UNUSABLE);
    expect(await run('answer({ ok: true, search: { query: null } })')).toEqual(UNUSABLE);
    expect(await run('answer(null)')).toEqual(UNUSABLE);
    const deep = `'{"ok":true,"search":{"query":' + '['.repeat(4e5) + ']'.repeat(4e5) + ',"filters":[],"unknownMods":[]}}'`;
    expect(await run(`process.stdout.write(${deep}, () => process.exit(0))`)).toEqual(UNUSABLE);
  });
});

describe('runEngine with pricing rules', () => {
  const rule = { label: 'R', tradeStatIds: ['explicit.stat_1'], action: 'ignore' as const };
  const base = { id: 'b1', name: 'B', baseNames: ['Ring'], itemLevelMin: 1, itemLevelMax: 100 };
  const withRule = [{ ...base, rules: [rule] }];
  const rules = {
    bases: [{ id: 'b1', name: 'B' }],
    applied: [{ label: 'R', action: 'ignore' }],
    notApplied: [{ label: 'R2', reason: 'no' }],
    mods: [{ label: 'M', tradeStatIds: ['explicit.stat_1'], problem: null }],
  };
  const search = { query: {}, filters: [], unknownMods: [] };
  const answerWith = (value: unknown, bases: EngineInput['bases'] = withRule) =>
    runEngine(
      fileWith(`answer(${JSON.stringify({ ok: true, search, ninja: null, rules: value })})`),
      { ...INPUT, bases },
    );
  const UNSURE = { ok: false, error: 'It is not known whether the pricing rules were applied' };

  it('hands over the bases and says what became of the rules', async () => {
    expect(await answerWith(rules)).toEqual({ ok: true, search, ninja: null, rules });
    const file = fileWith('answer({ ok: false, error: JSON.stringify(input.bases) })');
    const answer = await runEngine(file, { ...INPUT, bases: withRule });
    expect(JSON.parse(answer.ok ? '' : answer.error)).toEqual(withRule);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['no lists', { ...rules, mods: undefined }],
    ['a base that was not sent', { ...rules, bases: [{ id: 'b2', name: 'B' }] }],
    ['an unknown action', { ...rules, applied: [{ label: 'R', action: 'double' }] }],
    ['no reason', { ...rules, notApplied: [{ label: 'R' }] }],
    [
      'ids that are no texts',
      { ...rules, mods: [{ label: 'M', tradeStatIds: [1], problem: null }] },
    ],
  ])('fails for a base with rules when the engine says %s', async (_, value) => {
    expect(await answerWith(value)).toEqual(UNSURE);
    const withoutRules = [{ ...base, rules: [] }];
    expect(await answerWith(value, withoutRules)).toMatchObject({ ok: true, rules: null });
    expect(await answerWith(value, [])).toMatchObject({ ok: true });
  });

  it('keeps the reason of the engine when it has one', async () => {
    const file = fileWith('answer({ ok: false, error: "no" })');
    expect(await runEngine(file, { ...INPUT, bases: withRule })).toEqual({
      ok: false,
      error: 'no',
    });
  });
});

describe('loadEngine', () => {
  const KEY = 'price-checks/engine/1.0.0-1.cjs';
  const file = new TextEncoder().encode(standIn('answer({ ok: false, error: input.league })'));
  async function published(sha256: string): Promise<MemoryObjectStore> {
    const store = new MemoryObjectStore();
    await store.put(KEY, file);
    await putJson(store, ENGINE_POINTER, { version: '1.0.0', key: KEY, sha256 });
    return store;
  }

  it('runs the published file', async () => {
    const engine = await loadEngine(await published(sha256Of(file)));
    expect(engine.version).toBe('1.0.0');
    expect(await engine.read({ text: 'x', league: 'Standard' })).toEqual({
      ok: false,
      error: 'Standard',
    });
    await engine.dispose();
    expect(await engine.read({ text: 'x', league: 'Standard' })).toEqual(CRASHED);
  });

  it('refuses one that is not there or not the one that was built', async () => {
    await expect(loadEngine(new MemoryObjectStore())).rejects.toThrow(/no price engine/);
    await expect(loadEngine(await published('0'))).rejects.toThrow(/not the one that was built/);
  });
});
