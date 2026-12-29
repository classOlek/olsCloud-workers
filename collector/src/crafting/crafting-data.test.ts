import { describe, expect, it } from 'vitest';
import type { GameId } from '@classolek/shared';
import { getJson, MemoryObjectStore } from '../checkpoint/object-store.js';
import { FakeClock } from '../rate-limit/clock.js';
import { buildCraftingData, CraftingStepError, type CraftingSummary } from './crafting-data.js';
import type { IconIndex } from './icons.js';
import type { Pointer } from './planner-store.js';
import type { ModTree } from './poe1-tree.js';
import type { Poe2Base, Poe2Index } from './poe2-catalog.js';
import { FakeWeb, gameMods, TRADE_STATS } from './test-data.js';

const put = (store: MemoryObjectStore, key: string, body: string | Uint8Array): Promise<void> =>
  store.put(key, typeof body === 'string' ? new TextEncoder().encode(body) : body);

async function setup(game: GameId) {
  const store = new MemoryObjectStore();
  const web = new FakeWeb(game);
  const clock = new FakeClock(Date.parse('2026-01-01T00:00:00.000Z'));
  if (game === 'poe1') {
    await put(store, 'planner/inputs/trade-stats.json', TRADE_STATS);
    await put(
      store,
      'planner/inputs/trade-stats.meta.json',
      '{"at":"2025-12-31T00:00:00.000Z","agentName":"PC"}',
    );
    await put(store, 'planner/solver-catalogs/harvest.json', '{"ok":true,"crafts":[1]}');
    await put(store, 'planner/solver-catalogs/currencies.json', '{"ok":true,"currencies":[1]}');
  } else {
    await put(store, 'trade/stats.json', TRADE_STATS);
  }
  const run = (): Promise<CraftingSummary> => {
    clock.advance(60_000);
    return buildCraftingData(game, { clock, web, store, log: () => undefined });
  };
  const pointer = (area: string) => getJson<Pointer>(store, `planner/${area}/current.json`);
  const file = async <T>(area: string, name: string): Promise<T> =>
    (await getJson<T>(store, `planner/${area}/${(await pointer(area))!.version}/${name}`))!;
  const keys = async (prefix: string): Promise<string[]> =>
    (await store.listDetailed(prefix)).map(({ key }) => key.slice(prefix.length)).sort();
  return { store, web, run, pointer, file, keys };
}

const stepOf = (summary: CraftingSummary, id: string) =>
  summary.steps.find((step) => step.id === id);

describe('PoE1 crafting data', () => {
  it('publishes six catalogs and reports the steps', async () => {
    const { run, file, keys, pointer } = await setup('poe1');
    const summary = await run();
    expect(await keys(`planner/catalogs/${summary.version}/`)).toEqual([
      'currencies.json',
      'fossils.json',
      'harvest.json',
      'labels.json',
      'mod_tree.json',
      'trade_stats.json',
    ]);
    expect(await pointer('catalogs')).toEqual({
      version: summary.version,
      builtAt: '2026-01-01T00:01:00.000Z',
    });
    expect(summary).toMatchObject({ changed: true, gameCheck: null });
    expect(summary.steps.map(({ id, state }) => [id, state])).toEqual([
      ['mods', 'ok'],
      ['notables', 'ok'],
      ['trade-stats', 'ok'],
      ['solver-lists', 'ok'],
      ['game-mods', 'missing'],
      ['icons', 'ok'],
    ]);
    expect(stepOf(summary, 'trade-stats')?.at).toBe('2025-12-31T00:00:00.000Z');

    const { meta, tree } = await file<ModTree>('catalogs', 'mod_tree.json');
    expect(meta).toMatchObject({ builtAt: '2026-01-01T00:01:00.000Z', joinMisses: 0 });
    expect(meta.groups[0]).toBe('Body Armours');
    // RePoE lists it with mods, but nobody can craft it.
    expect(JSON.stringify(tree)).not.toContain('"Gold"');
    const [base] = tree['Body Armours']!.bases;
    expect(base).toMatchObject({ label: 'Body Armour (STR)', bases: ['Plate Vest'] });
    expect(Object.keys(base!.pools)).toEqual(['Base', 'Shaper', 'Corrupted']);
    expect(base!.pools['Base']!.map((line) => [line.statId, line.label])).toEqual([
      ['Suffix|BaseReservationPosPct', '#% increased Reservation'],
      ['Prefix|BaseMaximumLife', '+# to maximum Life'],
    ]);
    expect(base!.pools['Base']![1]).toMatchObject({
      tradeStatIds: ['explicit.life'],
      tiers: [
        { name: 'Hale', min: 10, max: 19, weight: 1000, ilvl: 1, internalName: 'Life1' },
        { name: 'Healthy', min: 20, max: 29, weight: 500, ilvl: 10, internalName: 'Life2' },
      ],
    });
    expect(base!.pools['Corrupted']![0]!.statId).toBeNull();
    expect(await file('catalogs', 'fossils.json')).toMatchObject({
      fossils: [
        {
          name: 'Pristine Fossil',
          simulated: true,
          tags: [
            { tag: 'life', factor: 10 },
            { tag: 'defences', factor: 0 },
          ],
        },
      ],
    });
    expect(await file('catalogs', 'labels.json')).toMatchObject({
      mods: { 'Prefix|BaseMaximumLife': '+# to maximum Life' },
    });
  });

  it('takes the level and the name of a gem from the text of the mod', async () => {
    const { run, file } = await setup('poe1');
    await run();
    const { tree } = await file<ModTree>('catalogs', 'mod_tree.json');
    expect(tree['Body Armours']!.bases[0]!.pools['Shaper']![0]).toMatchObject({
      statId: 'Suffix|LocalDisplaySocketedGemsGetForkLevel',
      label: 'Socketed Gems are Supported by Level # Fork Support',
      tradeStatIds: ['explicit.fork'],
      tiers: [{ min: 18, max: 18 }],
    });
  });

  it('downloads nothing while no source and no input changed', async () => {
    const { run, web, store } = await setup('poe1');
    const first = await run();
    web.gets.length = 0;
    expect(await run()).toEqual({ ...first, changed: false });
    expect(web.gets).toEqual([]);

    await put(store, 'planner/inputs/trade-stats.json', `${TRADE_STATS} `);
    expect((await run()).changed).toBe(true);
    expect(web.gets).not.toEqual([]);
  });

  it('keeps the current and the previous version', async () => {
    const { run, web, keys } = await setup('poe1');
    const versions: string[] = [];
    for (const name of ['One', 'Two', 'Three']) {
      web.edit('mods.json', (mods: Record<string, object>) => ({
        ...mods,
        Life1: { ...mods['Life1'], name },
      }));
      versions.push((await run()).version);
    }
    const folders = (await keys('planner/catalogs/')).map((key) => key.split('/')[0]);
    expect(new Set(folders)).toEqual(new Set(['current.json', versions[1], versions[2]]));
  });

  it('takes a missing input from the current version', async () => {
    const { run, store } = await setup('poe1');
    await run();
    for (const key of [
      'inputs/trade-stats',
      'solver-catalogs/harvest',
      'solver-catalogs/currencies',
    ]) {
      await store.delete(`planner/${key}.json`);
    }
    await store.delete('planner/build-state.json');
    const rebuilt = await run();
    expect(rebuilt.changed).toBe(false);
    expect(stepOf(rebuilt, 'trade-stats')?.state).toBe('stale');
    expect(stepOf(rebuilt, 'solver-lists')?.state).toBe('stale');
  });

  it('stops without trade stats when there is no version to take them from', async () => {
    const { run, store, pointer } = await setup('poe1');
    await store.delete('planner/inputs/trade-stats.json');
    await expect(run()).rejects.toMatchObject({ step: 'trade-stats' });
    expect(await pointer('catalogs')).toBeUndefined();
  });

  it('refuses a source that lost most of its mods', async () => {
    const { run, web, pointer } = await setup('poe1');
    const { version } = await run();
    web.edit('mods_by_base.json', ({ Jewels }: { Jewels: object }) => ({ Jewels }));
    await expect(run()).rejects.toThrow(/delete planner\/catalogs\/current\.json/);
    expect((await pointer('catalogs'))?.version).toBe(version);
  });

  it('publishes nothing after a failed download', async () => {
    const { run, web, pointer } = await setup('poe1');
    web.broken = ['fossils.json'];
    const error = await run().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CraftingStepError);
    expect(await pointer('catalogs')).toBeUndefined();
  });

  it("prefers the game's stat names and reports what differs from it", async () => {
    const { run, file, store } = await setup('poe1');
    const rows = [
      ['Life1', 'Hale', 'Prefix', 1, [['base_maximum_life', 10, 19]]],
      ['Life2', 'Healthy', 'Prefix', 11, [['base_maximum_life', 20, 29]]],
    ];
    const statIds = { base_maximum_life: 'BaseMaxLife', unused_stat: 'UnusedStat' };
    await put(store, 'planner/inputs/game-mods.json.gz', gameMods(rows, statIds));
    await put(store, 'planner/inputs/game-mods.meta.json', '{"at":"T","agentName":"PC"}');
    const summary = await run();
    expect(summary.gameCheck).toMatchObject({
      at: 'T',
      agentName: 'PC',
      checked: 2,
      mismatched: 2,
    });
    expect(summary.gameCheck!.examples).toContain('Life2: level "10", in the game "11"');
    // The other mods are not in the table.
    expect(stepOf(summary, 'game-mods')?.state).toBe('stale');
    const { tree } = await file<ModTree>('catalogs', 'mod_tree.json');
    expect(tree['Body Armours']!.bases[0]!.pools['Base']!.map((line) => line.statId)).toContain(
      'Prefix|BaseMaxLife',
    );
  });

  it('goes on without a mod table it cannot read', async () => {
    const { run, store } = await setup('poe1');
    const bad = [
      new Uint8Array([1, 2]),
      gameMods([['Life1']]),
      gameMods([['Life1', 'Hale', 'Prefix', 1, []]], {}, 'poe2'),
    ];
    for (const bytes of bad) {
      await put(store, 'planner/inputs/game-mods.json.gz', bytes);
      const summary = await run();
      expect(stepOf(summary, 'game-mods')?.state).toBe('failed');
      expect(summary.gameCheck).toBeNull();
    }
  });
});

describe('PoE2 crafting data', () => {
  it('publishes an index and a file per base, without weights', async () => {
    const { run, file } = await setup('poe2');
    const summary = await run();
    expect(summary.counts).toMatchObject({ groups: 1, bases: 1, modLines: 4, tiers: 5 });
    const index = await file<Poe2Index>('catalogs', 'index.json');
    const key = 'body-armours-body-armour-str';
    const label = 'Body Armour (STR)';
    expect(index).toMatchObject({
      schema: 1,
      weights: false,
      groups: [
        {
          name: 'Body Armours',
          bases: [
            { key, label, baseNames: ['Plate Vest'], pools: ['Base', 'Corrupted', 'Desecrated'] },
          ],
        },
      ],
    });
    const base = await file<Poe2Base>('catalogs', `bases/${key}.json`);
    const [reduced, life] = base.pools['Base']!;
    expect(life).toEqual({
      statId: 'Prefix|BaseMaximumLife',
      label: '+# to maximum Life',
      modType: 'Prefix',
      group: 'IncreasedLife',
      tags: ['life'],
      tradeStatIds: ['explicit.life'],
      tiers: [
        {
          name: 'Hale',
          min: 10,
          max: 19,
          ilvl: 1,
          internalName: 'Life1',
          tradeRanges: [[10, 19]],
        },
        {
          name: 'Healthy',
          min: 20,
          max: 29,
          ilvl: 10,
          internalName: 'Life2',
          tradeRanges: [[20, 29]],
        },
      ],
    });
    // As the player reads it. The trade site lists only the "increased" wording.
    expect(reduced).toMatchObject({
      label: '#% reduced Reservation',
      tradeStatIds: ['explicit.reservation'],
      tiers: [{ min: 10, max: 20, tradeRanges: [[-20, -10]] }],
    });
  });

  it('gives an item the mods of bones that its tags let on it', async () => {
    const { run, file } = await setup('poe2');
    await run();
    const key = 'body-armours-body-armour-str';
    const { pools } = await file<Poe2Base>('catalogs', `bases/${key}.json`);
    expect(pools['Desecrated']).toEqual([
      {
        // The same as for the mod that rolls: the consumer shows them as one.
        statId: 'Prefix|BaseMaximumLife',
        label: '+# to maximum Life',
        modType: 'Prefix',
        group: 'LifeOfBones',
        tags: ['unveiled_mod'],
        tradeStatIds: ['desecrated.life'],
        tiers: [
          {
            name: "Lord's",
            min: 30,
            max: 39,
            ilvl: 65,
            internalName: 'Bone1',
            tradeRanges: [[30, 39]],
          },
        ],
      },
    ]);
    // The sources do not say which items an essence's mod is for.
    expect(JSON.stringify(pools)).not.toContain('EssenceLife1');
  });

  it('refuses to lose a whole pool, but not to get one', async () => {
    const { run, web, pointer } = await setup('poe2');
    const without = (mods: Record<string, { domain: string }>): object =>
      Object.fromEntries(Object.entries(mods).filter(([, { domain }]) => domain !== 'desecrated'));
    let all = {};
    web.edit('mods.json', (mods: Record<string, { domain: string }>) => without((all = mods)));
    await run();
    web.edit('mods.json', () => all);
    expect((await run()).changed).toBe(true);
    const before = await pointer('catalogs');
    web.edit('mods.json', () => without(all as never));
    await expect(run()).rejects.toThrow(/only 0 mod lines in the pool Desecrated/);
    expect(await pointer('catalogs')).toEqual(before);
  });

  it('works without the trade lists', async () => {
    const { run, store } = await setup('poe2');
    await store.delete('trade/stats.json');
    const summary = await run();
    expect(stepOf(summary, 'trade-stats')?.state).toBe('missing');
    expect(summary.counts.tradeMatched).toBe(0);
  });
});

describe('icons', () => {
  it('stores each image once and indexes it by name and by art', async () => {
    const { run, file, pointer, keys, web } = await setup('poe2');
    const { counts } = await run();
    expect(counts.icons).toBe(5);
    expect(await pointer('icons')).toMatchObject({ layout: 2 });
    const { byArt, byName } = await file<IconIndex>('icons', 'index.json');
    const plate = byArt['art/2ditems/armours/plate vest.dds']!;
    expect(plate).toMatch(/^art\.2ditems\.armours\.plate~20vest\.[0-9a-f]{12}\.webp$/);
    expect(byName['Plate Vest']).toBe(plate);
    expect(byName).not.toHaveProperty('Golden Mantle');
    const stored = await keys('planner/icons/art/');
    expect(stored).toContain('placeholder.svg');
    expect(stored).toContain(plate);

    web.takeImages();
    web.edit('mods.json', (mods: object) => ({ ...mods, More: {} }));
    await run();
    // Only the art that had no image is asked for again.
    expect(web.takeImages()).toEqual(['Gone.webp']);
  });

  it('goes on where an interrupted run stopped', async () => {
    const { run, web, pointer } = await setup('poe2');
    web.broken = ['Unique.webp'];
    await expect(run()).rejects.toMatchObject({ step: 'icons' });
    expect(await pointer('icons')).toBeUndefined();
    expect(web.takeImages()).toContain('Plate%20Vest.webp');
    web.broken = [];
    await run();
    const second = web.takeImages();
    expect(second).toContain('Unique.webp');
    expect(second).not.toContain('Plate%20Vest.webp');
  });

  it('moves what only the old layout has', async () => {
    const { run, store, file } = await setup('poe1');
    const old = {
      byArt: { 'art/gone.dds': 'gone.png', 'art/2ditems/gold.dds': 'gold.png' },
      byName: { 'Old Thing': 'gone.png', Gold: 'gold.png' },
    };
    await put(store, 'planner/icons/current.json', '{"version":"0123456789ab","builtAt":"x"}');
    await put(store, 'planner/icons/0123456789ab/index.json', JSON.stringify(old));
    await put(store, 'planner/icons/0123456789ab/gone.png', 'old image');
    await run();
    const { byArt, byName } = await file<IconIndex>('icons', 'index.json');
    expect(byArt['art/gone.dds']).toMatch(/^art\.gone\.[0-9a-f]{12}\.png$/);
    expect(byName['Old Thing']).toBe(byArt['art/gone.dds']);
    expect(byName['Gold']).toMatch(/\.webp$/);
    const image = await store.get(`planner/icons/art/${byArt['art/gone.dds']}`);
    expect(new TextDecoder().decode(image)).toBe('old image');

    // And keeps it in the next versions.
    await store.delete('planner/build-state.json');
    expect((await run()).changed).toBe(false);
  });
});
