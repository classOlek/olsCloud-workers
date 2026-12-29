import { describe, expect, it } from 'vitest';
import { MemoryObjectStore, putJson } from '../checkpoint/object-store.js';
import { parseConfig, type CollectorConfig } from '../config-file.js';
import { gameOf, RUN_CONFIG_ENV, resolveRunConfig, serializeRunConfig } from './panel-config.js';

const base: CollectorConfig = parseConfig(
  {
    league: 'Standard',
    depth: 500,
    ladderPageSize: 200,
    maxRunMillis: 1_500_000,
    maxWaitMillis: 300_000,
    maxAttempts: 3,
    workerCount: 4,
    earlyStopQuorum: 0,
    collectCooldownMinutes: 30,
    abortCooldownHours: 6,
    paceFileTtlHours: 3,
    maxTransformAttempts: 3,
    treeUrl: 'https://example.test/tree-{version}.json',
    retentionBudgetBytes: 9_000_000_000,
    archiveEnabled: false,
    archiveRepo: 'owner/archive',
    archiveMaxPerRun: 10,
  },
  {},
  { Standard: '3.29' },
);

async function storeWith(docs: Record<string, unknown>): Promise<MemoryObjectStore> {
  const store = new MemoryObjectStore();
  for (const [key, doc] of Object.entries(docs)) await putJson(store, key, doc);
  return store;
}

describe('resolveRunConfig', () => {
  it('is the base when the panel has never saved', async () => {
    const resolved = await resolveRunConfig(new MemoryObjectStore(), {}, base);
    expect(resolved).toEqual({ config: base, revisions: { game: 0, shared: 0 } });
  });

  it('puts the panel above the base and a dispatch input above the panel', async () => {
    const store = await storeWith({
      'config/poe1.json': {
        revision: 7,
        values: { league: 'Mirage', leagues: { Mirage: '3.28' }, depth: 900, earlyStopQuorum: 0 },
      },
      'config/shared.json': { revision: 2, values: { retentionBudgetBytes: 8e9 } },
    });
    const resolved = await resolveRunConfig(
      store,
      { COLLECTOR_INPUT_DEPTH: '50', COLLECTOR_INPUT_LEAGUE: '' },
      base,
    );
    expect(resolved.revisions).toEqual({ game: 7, shared: 2 });
    expect(resolved.config).toMatchObject({
      league: 'Mirage',
      leagues: { Standard: '3.29', Mirage: '3.28' },
      depth: 50,
      retentionBudgetBytes: 8e9,
      workerCount: 4,
    });
  });

  it('never takes the other game’s settings, nor a key the panel does not own', async () => {
    const store = await storeWith({
      'config/poe2.json': { revision: 1, values: { workerCount: 9 } },
      'config/poe1.json': { revision: 1, values: { treeUrl: 'https://elsewhere.test' } },
      // Saved by the panel before the setting was removed.
      'config/shared.json': { revision: 1, values: { keepRecentDetail: 6 } },
    });
    expect((await resolveRunConfig(store, {}, base)).config).toEqual(base);
  });

  it('takes PoE2 from its own file and object, never from PoE1’s repository variables', async () => {
    const store = await storeWith({
      'config/poe1.json': { revision: 3, values: { league: 'Mirage' } },
      'config/poe2.json': { revision: 2, values: { depth: 900 } },
      'config/shared.json': { revision: 1, values: { retentionBudgetBytes: 8e9 } },
    });
    const { config, revisions } = await resolveRunConfig(store, {
      COLLECTOR_GAME: 'poe2',
      COLLECTOR_LEAGUE: 'Covens',
      COLLECTOR_LEAGUES: '{"Covens":"3.30"}',
    });
    expect(revisions).toEqual({ game: 2, shared: 1 });
    expect(config).toMatchObject({ depth: 900, retentionBudgetBytes: 8e9 });
    expect(config.leagues).toHaveProperty([config.league]);
    expect(config.leagues).not.toHaveProperty('Covens');
  });

  it('stops on a game it does not know', () => {
    expect(gameOf({})).toBe('poe1');
    expect(() => gameOf({ COLLECTOR_GAME: 'PoE2' })).toThrow(/unknown COLLECTOR_GAME/);
  });

  it.each([
    ['no values', { revision: 1 }, /"values"/],
    ['a fraction', { values: { workerCount: 1.5 } }, /whole number/],
    ['zero slots', { values: { workerCount: 0 } }, /workerCount/],
    ['text for a number', { values: { depth: '500' } }, /depth/],
    ['a blank league', { values: { league: ' ' } }, /league/],
  ])('fails the run on %s', async (_name, doc, message) => {
    const store = await storeWith({ 'config/poe1.json': doc });
    await expect(resolveRunConfig(store, {}, base)).rejects.toThrow(message);
  });

  it('a job that was handed a configuration ignores a later save', async () => {
    const store = await storeWith({
      'config/poe1.json': { revision: 1, values: { workerCount: 6 } },
    });
    const first = await resolveRunConfig(store, {}, base);
    await putJson(store, 'config/poe1.json', { revision: 2, values: { workerCount: 9 } });
    const env = { [RUN_CONFIG_ENV]: serializeRunConfig(first), COLLECTOR_WORKER_COUNT: '3' };
    const later = await resolveRunConfig(store, env, base);
    expect(later).toEqual(first);
    expect(later.config.workerCount).toBe(6);
  });

  it('an empty hand-off fails instead of resolving again', async () => {
    await expect(
      resolveRunConfig(new MemoryObjectStore(), { [RUN_CONFIG_ENV]: '' }, base),
    ).rejects.toThrow(/empty/);
  });
});
