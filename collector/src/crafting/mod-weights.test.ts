import { describe, expect, it } from 'vitest';
import { getJson, MemoryObjectStore } from '../checkpoint/object-store.js';
import { FakeClock } from '../rate-limit/clock.js';
import type { HttpResponse } from '../sources/types.js';
import { buildCraftingData } from './crafting-data.js';
import {
  buildModWeights,
  RULES_CODE_VERSION,
  type ModWeights,
  type ModWeightsSummary,
} from './mod-weights.js';
import type { Pointer } from './planner-store.js';
import { poe2CraftedLines } from './poe2-catalog.js';
import { renderModWeightsSummary } from '../run-summary.js';
import { FakeWeb } from './test-data.js';

const MAIL = 'Metadata/Items/Armours/BodyArmours/FourBodyStrDexInt3';
const MAIL_2 = `${MAIL}Verisium1`;
const PLATE_KEY = 'body-armours-body-armour-str';
const JEWEL_KEY = 'jewels-ruby';

/** An invented file in the shape of the source: a body armour, a jewel and Grasping Mail. */
function coeData() {
  const table = <T extends object>(...entries: T[]) => ({ entries });
  const group = (id: number, type: number, influence: number, families: number[]) => ({
    id,
    type,
    influence,
    families,
    gtags: [] as number[],
    gvals: [] as number[],
  });
  return {
    families: table({ id: 0, key: 'Life' }, { id: 1, key: 'Ease' }, { id: 2, key: 'Abyss' }),
    items: table(
      { id: 1, key: 'Plate', class: 4 },
      { id: 2, key: MAIL, class: 9 },
      { id: 3, key: 'RubyJewel', class: 7 },
      { id: 4, key: 'Gold', class: null },
      { id: 5, key: 'EssenceItem', class: null },
    ),
    modgroups: table(
      group(1, 1, 6, [0]),
      group(2, 2, 6, [1]),
      group(3, 5, 6, [0]),
      group(4, 2, 1000, [2, 1]),
      group(5, 1, 1009, [0]),
      group(6, 1, 0, [0]),
    ),
    mods: table(
      { id: 71, key: 'Life1', group: 1 },
      { id: 72, key: 'Life2', group: 1 },
      { id: 73, key: 'Reservation1', group: 2 },
      { id: 74, key: 'Corrupted1', group: 3 },
      { id: 75, key: 'Abyss1', group: 4 },
      { id: 76, key: 'Genesis1', group: 5 },
      { id: 77, key: 'Genesis2', group: 5 },
      { id: 78, key: 'OldGame1', group: 6 },
    ),
    classes: table(
      { id: 4, group: 1, class: 24 },
      { id: 7, group: 10, class: 30 },
      { id: 9, group: 1, class: 24 },
    ),
    classmods: {
      4: { 71: 900, 72: 450, 73: 300, 74: 1, 75: 1, 78: 1 },
      7: { 71: 1 },
      9: { 71: 150, 73: 300, 76: 250, 77: 1 },
    } as Record<string, Record<string, number>>,
    essences: {
      entries: [
        { id: 0, item: 5, type: 0 },
        { id: 1, item: 5, type: 3 },
      ],
      // Life1 is real for both tiers, Genesis1 only for "perfect".
      byessences: { 0: { 24: [71, 76] }, 1: { 24: [76] } },
      classmods: {},
      basemods: { 4: { 71: 0, 76: 0 } },
    },
    emotions: { items: { 5: { 7: [71] } } },
    methods: {
      crafting: [
        {
          label: 'Currencies',
          constraints: ['is_modifiable'],
          elements: [
            {
              handler: 'poe2_exalted_perfect',
              item: 4,
              constraints: ['rarity_rare'],
              omens: ['OmenA'],
              properties: [{ key: 'min_mod_level', value: 50 }],
            },
          ],
        },
        { handler: 'poe2_essence', label: 'Perfect', elements: 'poe2_essences' },
      ],
      omens: { entries: [{ item: 4, action: 'OmenA', constraints: null }] },
    },
  };
}
type Coe = ReturnType<typeof coeData>;

const page = (patch: string, version: number, code: string): string =>
  `<script src="packages/files/package_poe2.js?v=${code}"></script>
   <div id='coeConstants' class='hidden'>{"core":{"currentPatch":"${patch}","patches":[{"number":"${patch}","league":"L"}]}}</div>
   <script src="json/poe2/${patch}/localization/english.json?v=${version}"></script>
   <script src="json/poe2/${patch}/data.json?v=${version}"></script>`;

async function setup() {
  const store = new MemoryObjectStore();
  const web = new FakeWeb('poe2');
  const clock = new FakeClock(Date.parse('2026-01-01T00:00:00.000Z'));
  web.edit('base_items.json', (items: Record<string, object>) => ({
    ...items,
    [MAIL]: { ...items['Plate'], name: 'Grasping Mail' },
    [MAIL_2]: { ...items['Plate'], name: 'Runeforged Grasping Mail' },
    Test: { ...items['Plate'], name: '[DNT] Test' },
    RubyJewel: { ...items['Plate'], item_class: 'Jewel', name: 'Ruby' },
    EssenceItem: { ...items['Gold'], name: 'Essence' },
  }));
  web.edit('mods_by_base.json', (byBase: Record<string, Record<string, { bases: string[] }>>) => {
    byBase['Body Armours']!['str_armour,body_armour,default']!.bases.push(MAIL, 'Test');
    const mods = { prefix: { IncreasedLife: { Life1: 1 } } };
    return { ...byBase, Jewels: { 'jewel,default': { bases: ['RubyJewel'], mods } } };
  });
  web.edit('mods.json', (mods: Record<string, object>) => {
    const like = (name: string, ...groups: string[]) => ({ ...mods[name], groups });
    return {
      ...mods,
      Life1: like('Life1', 'Life'),
      Life2: like('Life2', 'Life'),
      Reservation1: like('Reservation1', 'Ease'),
      Corrupted1: like('Corrupted1', 'Life'),
      Abyss1: like('Reservation1', 'Ease', 'Abyss'),
      Genesis1: like('Life1', 'Life'),
      Genesis2: like('Life1', 'Life'),
      OldGame1: like('Life1', 'Life'),
    };
  });
  const buildCatalog = () => buildCraftingData('poe2', { clock, web, store, log: () => undefined });
  await buildCatalog();

  const site = {
    patch: '1.0.1',
    version: 100,
    code: RULES_CODE_VERSION,
    status: 200,
    dataStatus: 200,
    data: coeData(),
  };
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const log: string[] = [];
  const run = (acceptChanges = false): Promise<ModWeightsSummary> => {
    clock.advance(60_000);
    return buildModWeights(
      { userAgent: 'agent/1.0 (mail)', acceptChanges },
      {
        clock,
        web,
        store,
        log: (message) => log.push(message),
        http: ({ url, headers }): Promise<HttpResponse> => {
          requests.push({ url, headers });
          const isData = url.includes('data.json');
          return Promise.resolve({
            status: isData ? site.dataStatus : site.status,
            headers: { 'last-modified': 'Thu, 24 Dec 2026 03:45:35 GMT' },
            body: isData
              ? `coedata=${JSON.stringify(site.data)};`
              : page(site.patch, site.version, site.code),
          });
        },
      },
    );
  };
  /** Changes the data as the site would: under a new version. */
  const edit = (change: (data: Coe) => void): void => {
    change(site.data);
    site.version++;
  };
  const pointer = () => getJson<Pointer>(store, 'planner/mod-weights/current.json');
  const file = async (): Promise<ModWeights> =>
    (await getJson<ModWeights>(
      store,
      `planner/mod-weights/${(await pointer())!.version}/mod-weights.json`,
    ))!;
  return { store, web, run, site, edit, requests, log, pointer, file, buildCatalog };
}

describe('mod weights', () => {
  it('publishes one file that says it is estimated', async () => {
    const { run, file, pointer, requests, store } = await setup();
    const summary = await run();
    expect(await pointer()).toEqual({ version: summary.version, builtAt: summary.versionBuiltAt });
    expect(requests.map(({ url }) => url)).toEqual([
      'https://beta.craftofexile.com/?game=poe2',
      'https://beta.craftofexile.com/json/poe2/1.0.1/data.json?v=100',
    ]);
    expect(requests.every(({ headers }) => headers['user-agent'] === 'agent/1.0 (mail)')).toBe(
      true,
    );
    const stored = await file();
    const catalog = await getJson<Pointer>(store, 'planner/catalogs/current.json');
    expect(stored).toMatchObject({
      schema: 1,
      game: 'poe2',
      estimated: true,
      source: {
        name: 'Craft of Exile',
        patch: '1.0.1',
        league: 'L',
        version: '100',
        codeVersion: RULES_CODE_VERSION,
        lastModified: '2026-12-24T03:45:35.000Z',
      },
      catalogVersion: catalog!.version,
      joined: { pairs: 4, known: 3 },
    });
    expect(summary).toMatchObject({ changed: true, counts: { bases: 2, pairs: 4, known: 3 } });
    // No id of the source, only names.
    expect(JSON.stringify(stored)).not.toMatch(/"7[1-8]"|\b7[1-8]\b[,\]]/);
    expect(stored.mods['Abyss1']).toEqual({
      type: 'suffix',
      modType: 'of Ease',
      families: ['Ease', 'Abyss'],
      level: 5,
      tags: ['life'],
    });
    expect(stored.mods).not.toHaveProperty('OldGame1');
  });

  it('gives unknown pools a list of mods and never a number', async () => {
    const { run, file } = await setup();
    await run();
    const { bases } = await file();
    expect(bases[PLATE_KEY]).toMatchObject({
      coeClass: 4,
      pools: {
        base: { known: true, weights: { Life1: 900, Life2: 450, Reservation1: 300 } },
        corrupted: { known: false, mods: ['Corrupted1'] },
        desecrated: { known: false, mods: ['Abyss1'] },
      },
    });
    expect(bases[JEWEL_KEY]).toEqual({
      coeClass: 7,
      pools: { base: { known: false, mods: ['Life1'] } },
    });
  });

  it('leaves out a real-looking number that the site calls unknown', async () => {
    const { run, file, edit } = await setup();
    edit(({ classmods }) => {
      classmods[4]![75] = 1000;
      classmods[7]![71] = 1000;
    });
    await run();
    const { bases } = await file();
    expect(bases[PLATE_KEY]!.pools.desecrated).toEqual({ known: false, mods: ['Abyss1'] });
    expect(bases[JEWEL_KEY]!.pools.base).toEqual({ known: false, mods: ['Life1'] });
  });

  it('keeps Grasping Mail apart and marks it as unsupported', async () => {
    const { run, file } = await setup();
    await run();
    expect((await file()).bases[PLATE_KEY]!.variants).toEqual([
      {
        supported: false,
        coeClass: 9,
        names: ['Grasping Mail'],
        baseItems: [MAIL],
        pools: {
          base: { known: true, weights: { Life1: 150, Reservation1: 300 } },
          genesisTree: { known: true, weights: { Genesis1: 250 }, unknown: ['Genesis2'] },
        },
      },
    ]);
  });

  describe('lines of the mods that only essences add', () => {
    const TRADE = 'trade/stats.json';
    const crafted = (...ids: string[]) =>
      new TextEncoder().encode(
        JSON.stringify({
          result: ids.map((id) => ({
            id: id.split('.')[0],
            entries: [{ id, text: '# to maximum Life' }],
          })),
        }),
      );

    it('are those of the catalog, with the ids of crafted mods', async () => {
      const { run, file, store } = await setup();
      await store.put(TRADE, crafted('explicit.life', 'crafted.life'));
      const { counts } = await run();
      const { lines, essences } = await file();
      expect(counts.lines).toBe(1);
      expect(lines).toEqual({
        Genesis1: {
          statId: 'Prefix|BaseMaximumLife',
          label: '+# to maximum Life',
          modType: 'Prefix',
          group: 'Hale',
          tags: ['life'],
          tradeStatIds: ['crafted.life'],
          tiers: [
            {
              name: 'Hale',
              min: 10,
              max: 19,
              ilvl: 1,
              internalName: 'Genesis1',
              tradeRanges: [[10, 19]],
            },
          ],
        },
      });
      // Every outcome has a line in the catalog of its base, or here.
      const catalog = await getJson<Pointer>(store, 'planner/catalogs/current.json');
      for (const { mods, bases } of essences.flatMap(({ outcomes }) => outcomes)) {
        for (const key of bases) {
          const path = `planner/catalogs/${catalog!.version}/bases/${key}.json`;
          const text = JSON.stringify(await getJson(store, path));
          for (const mod of mods) expect(text.includes(`"${mod}"`) || mod in lines).toBe(true);
        }
      }
    });

    it('has a mod that the catalog knows on other bases only', async () => {
      const { run, file, edit } = await setup();
      edit(({ essences, classmods }) => {
        essences.entries.push({ id: 2, item: 5, type: 3 });
        Object.assign(essences.byessences, { 2: { 30: [72] } });
        Object.assign(essences.basemods, { 7: { 72: 0 } });
        classmods[7]![72] = 1;
      });
      await run();
      const { lines, bases } = await file();
      expect(bases[PLATE_KEY]!.pools.base).toMatchObject({ weights: { Life2: 450 } });
      expect(lines['Life2']).toMatchObject({ label: '+# to maximum Life', tiers: [{ ilvl: 10 }] });
    });

    it('come without ids when the site lists the mod only as explicit, or nothing is stored', async () => {
      const { run, file, store, log } = await setup();
      await run();
      expect((await file()).lines['Genesis1']).not.toHaveProperty('tradeStatIds');
      expect(log.join()).toContain('no line has a trade id');
      await store.put(TRADE, crafted('explicit.life'));
      // The new list counts as something new, also when the result is the same.
      expect((await run()).changed).toBe(false);
      expect((await file()).lines['Genesis1']).not.toHaveProperty('tradeStatIds');
    });

    it('are compared before a new file replaces the old one', async () => {
      const { run, file, store, pointer } = await setup();
      await store.put(TRADE, crafted('crafted.life'));
      await run();
      const before = await pointer();
      await store.delete(TRADE);
      await expect(run()).rejects.toThrow(/only 0 lines have a trade id.*accept_changes/);
      expect(await pointer()).toEqual(before);
      expect((await run(true)).changed).toBe(true);
      // A file from before there were lines.
      const old = { ...(await file()), lines: undefined };
      const key = `planner/mod-weights/${(await pointer())!.version}/mod-weights.json`;
      await store.put(key, new TextEncoder().encode(JSON.stringify(old)));
      await store.put(TRADE, crafted('crafted.life'));
      expect((await run()).changed).toBe(true);
    });

    it('refuse a mod that two kinds of items word differently', () => {
      const text = (string: string) => [
        {
          ids: ['x'],
          English: [
            {
              condition: [{ min: null, max: null, negated: null }],
              format: ['#'],
              index_handlers: [[]],
              string,
            },
          ],
        },
      ];
      const item = { release_state: 'released', implicits: [], tags: [], visual_identity: null };
      const input = {
        mods: {
          Mod1: {
            domain: 'item',
            generation_type: 'prefix',
            groups: [],
            implicit_tags: [],
            name: 'Mod',
            required_level: 1,
            spawn_weights: [],
            adds_tags: [],
            type: 'Mod',
            stats: [{ id: 'x', min: 1, max: 2 }],
            text: null,
          },
        },
        modsByBase: {
          All: { ring: { bases: ['R'], mods: {} }, relic: { bases: ['S'], mods: {} } },
        },
        baseItems: {
          R: { ...item, item_class: 'Ring', name: 'Ring' },
          S: { ...item, item_class: 'Relic', name: 'Relic' },
        },
        translations: {
          stat: text('{0} Life'),
          sanctum_relic: text('{0} Honour'),
          endgame_map: [],
          tablet: [],
        },
        tradeStats: undefined,
        gameMods: undefined,
      };
      const labels = (...keys: string[]) =>
        [...poe2CraftedLines(input, new Map([['Mod1', keys]])).values()].map(({ label }) => label);
      expect(labels('jewellery-ring')).toEqual(['# Life']);
      expect(labels('relics-relic')).toEqual(['# Honour']);
      expect(() => labels('jewellery-ring', 'relics-relic')).toThrow('Mod1 reads differently');
    });

    it('needs a trade list that can be read, but not the table of the game', async () => {
      const { run, store, log, requests } = await setup();
      const bad = new TextEncoder().encode('no');
      await store.put('planner/inputs/game-mods.json.gz', bad);
      await run();
      expect(log.join()).toContain('mod table is not used');
      await store.put(TRADE, bad);
      requests.length = 0;
      await expect(run()).rejects.toThrow('list of stats cannot be read');
      // The data was not asked for.
      expect(requests).toHaveLength(1);
    });
  });

  it('has the essences, emotions, omens and methods', async () => {
    const { run, file } = await setup();
    await run();
    const { essences, emotions, omens, methods } = await file();
    const essence = { item: 'EssenceItem', name: 'Essence' };
    expect(essences).toEqual([
      { ...essence, tier: 'lesser', outcomes: [{ mods: ['Life1'], bases: [PLATE_KEY] }] },
      { ...essence, tier: 'perfect', outcomes: [{ mods: ['Genesis1'], bases: [PLATE_KEY] }] },
    ]);
    expect(emotions).toEqual([{ ...essence, outcomes: [{ mods: ['Life1'], bases: [JEWEL_KEY] }] }]);
    expect(omens).toEqual([{ action: 'OmenA', item: 'Gold', name: 'Gold' }]);
    expect(methods).toEqual([
      {
        handler: 'poe2_exalted_perfect',
        item: 'Gold',
        name: 'Gold',
        min_mod_level: 50,
        constraints: ['is_modifiable', 'rarity_rare'],
        omens: ['OmenA'],
      },
      { handler: 'poe2_essence', name: 'Perfect' },
    ]);
  });

  it('asks only for the page while nothing changed', async () => {
    const { run, requests, site, web, buildCatalog } = await setup();
    const first = await run();
    requests.length = 0;
    web.gets.length = 0;
    expect(await run()).toEqual({ ...first, changed: false });
    expect(requests).toHaveLength(1);
    expect(web.gets).toEqual([]);

    site.version++;
    expect((await run()).changed).toBe(true);
    web.edit('mods.json', (mods: Record<string, object>) => ({
      ...mods,
      Life1: { ...mods['Life1'], name: 'New' },
    }));
    await buildCatalog();
    expect((await run()).changed).toBe(true);
  });

  describe('facts of the game files', () => {
    type Mods = Record<string, object>;
    const PREFIXES = 'local_maximum_prefixes_allowed_+';
    const SUFFIXES = 'local_maximum_suffixes_allowed_+';

    /** Gives one implicit to items, by their id and with a name. */
    async function withImplicit(stats: object[], items: Record<string, string>) {
      const env = await setup();
      env.web.edit('mods.json', (mods: Mods) => ({
        ...mods,
        Limit: { ...mods['Life1'], stats },
      }));
      env.web.edit('base_items.json', (all: Mods) => ({
        ...all,
        ...Object.fromEntries(
          Object.entries(items).map(([id, name]) => [
            id,
            { ...all[id], name, implicits: ['Limit'], release_state: 'released' },
          ]),
        ),
      }));
      return env;
    }

    it('has the items that hold another number of prefixes and suffixes', async () => {
      const stats = [
        { id: PREFIXES, min: -1, max: -1 },
        { id: SUFFIXES, min: 2, max: 2 },
        { id: 'other', min: 1, max: 5 },
      ];
      const { run, file } = await withImplicit(stats, { Hidden: 'Odd Vest', RubyJewel: 'Ruby' });
      await run();
      const { bases } = await file();
      const limits = { prefix: -1, suffix: 2 };
      expect(bases[PLATE_KEY]!.limits).toEqual({ 'Odd Vest': limits });
      expect(bases[JEWEL_KEY]!.limits).toEqual({ Ruby: limits });
    });

    it('has none for an item whose limits are normal', async () => {
      const { run, file } = await withImplicit([{ id: PREFIXES, min: 0, max: 0 }], { Plate: 'P' });
      await run();
      expect((await file()).bases[PLATE_KEY]).not.toHaveProperty('limits');
    });

    it.each([
      ['a range', { id: PREFIXES, min: 1, max: 2 }, 'Odd Vest', /in an unknown way/],
      ['another stat', { id: `${PREFIXES}%`, min: 1, max: 1 }, 'Odd Vest', /in an unknown way/],
      ['one name twice', { id: PREFIXES, min: 1, max: 1 }, 'Plate Vest', /two items of one name/],
    ])('refuses limits it cannot read: %s', async (_, stat, name, message) => {
      const { run, pointer } = await withImplicit([stat], { Hidden: name });
      await expect(run()).rejects.toThrow(message);
      expect(await pointer()).toBeUndefined();
    });

    const zero = (tag: string) => ({ tag, weight: 0 });
    const one = (tag: string) => ({ tag, weight: 1 });
    async function withTags(spawn_weights: object[]) {
      const env = await setup();
      env.web.edit('mods.json', (mods: Mods) => ({
        ...mods,
        Life1: { ...mods['Life1'], type: 'LifeType', adds_tags: ['no_ease', 'unused'] },
        Reservation1: { ...mods['Reservation1'], spawn_weights },
        // In no pool, so its tag blocks nothing.
        Fork1: { ...mods['Fork1'], adds_tags: ['no_fork'] },
      }));
      return env;
    }

    it('says which mods keep which others away', async () => {
      const { run, file } = await withTags([
        zero('no_ease'),
        zero('no_fork'),
        one('armour'),
        zero('default'),
      ]);
      await run();
      const { mods } = await file();
      expect(mods['Life1']).toMatchObject({ modType: 'LifeType', addsTags: ['no_ease'] });
      expect(mods['Life1']).not.toHaveProperty('blockedByTags');
      expect(mods['Reservation1']!.blockedByTags).toEqual(['no_ease']);
      expect(mods['Reservation1']).not.toHaveProperty('addsTags');
    });

    it.each([
      ['comes after one that allows the mod', [one('armour'), zero('no_ease')]],
      ['allows the mod', [one('no_ease')]],
    ])('refuses an added tag that %s', async (_, spawnWeights) => {
      const { run } = await withTags(spawnWeights);
      await expect(run()).rejects.toThrow('another effect');
    });
  });

  it('looks again when only the game files changed, and publishes only a new result', async () => {
    const { run, web, requests, file, store } = await setup();
    const first = await run();
    requests.length = 0;
    // Nothing of this is in the catalog.
    web.edit('base_items.json', (items: object) => ({ ...items, Other: { name: 'x' } }));
    expect(await run()).toEqual({ ...first, changed: false });
    expect(requests).toHaveLength(2);
    expect(await run()).toEqual({ ...first, changed: false });
    expect(requests).toHaveLength(3);

    web.edit('mods.json', (mods: Record<string, object>) => ({
      ...mods,
      Abyss1: { ...mods['Abyss1'], required_level: 65 },
    }));
    expect((await run()).changed).toBe(true);
    expect((await file()).mods['Abyss1']!.level).toBe(65);
    expect(store.keys()).toContain('planner/mod-weights/build-state.json');
  });

  it('says that the rules are outdated until somebody has compared them', async () => {
    const { run, site } = await setup();
    expect((await run()).rulesOutdated).toBe(false);
    site.code = '9999999999';
    for (const changed of [true, false]) {
      const summary = await run();
      expect(summary).toMatchObject({ changed, rulesOutdated: true });
      expect(renderModWeightsSummary(summary).markdown).toContain("site's code changed");
    }
  });

  it('publishes a base without known weights as unknown when the source lacks it', async () => {
    const { run, edit, file, log } = await setup();
    edit(({ items }) => (items.entries[2] = { id: 3, key: 'OtherJewel', class: 7 }));
    await run();
    expect((await file()).bases[JEWEL_KEY]).toEqual({
      coeClass: null,
      pools: { base: { known: false, mods: ['Life1'] } },
    });
    expect(log.join()).toContain(`${JEWEL_KEY} has 0 classes`);
  });

  it('keeps the current and the previous version', async () => {
    const { run, site, store } = await setup();
    const versions: string[] = [];
    for (let i = 0; i < 3; i++) {
      site.version++;
      versions.push((await run()).version);
    }
    const kept = store.keys().filter((key) => key.startsWith('planner/mod-weights/'));
    expect(kept.sort()).toEqual(
      [
        'planner/mod-weights/build-state.json',
        'planner/mod-weights/current.json',
        ...versions.slice(1).map((v) => `planner/mod-weights/${v}/mod-weights.json`),
      ].sort(),
    );
  });

  it('lists what the source does not know yet', async () => {
    const { run, file, web } = await setup();
    web.edit('base_items.json', (items: Record<string, object>) => ({
      ...items,
      Hidden: { ...items['Plate'], name: 'New Vest' },
    }));
    await run();
    expect((await file()).bases[PLATE_KEY]!.unknownItems).toEqual(['New Vest']);
  });
});

/** Which numbers count as weights, if the source has the same real-looking one everywhere. */
describe('known weights', () => {
  it.each<[influence: number, pool: string, known: boolean]>([
    [1000, 'desecrated', false],
    [1002, 'chronomancy', true],
    [1003, 'soul', true],
    [1004, 'berserking', true],
    [1005, 'marksman', true],
    [1006, 'decay', true],
    [1007, 'destruction', true],
    [1009, 'genesisTree', false],
    [1010, 'otherworldly', false],
    [1011, 'bloodmarked', false],
  ])('influence %i is the pool %s, known: %s', async (influence, pool, known) => {
    const { run, edit, file } = await setup();
    edit(({ modgroups, classmods }) => {
      modgroups.entries[3]!.influence = influence;
      classmods[4]![75] = 1000;
    });
    await run();
    const { base, corrupted, ...others } = (await file()).bases[PLATE_KEY]!.pools;
    expect(others).toEqual({
      [pool]: known ? { known, weights: { Abyss1: 1000 } } : { known, mods: ['Abyss1'] },
    });
    expect([base!.known, corrupted!.known]).toEqual([true, false]);
  });

  it.each(Array.from({ length: 15 }, (_, i) => [i + 1, i + 1 < 9] as const))(
    'item group %i: %s',
    async (group, known) => {
      const { run, edit, file } = await setup();
      edit(({ classes, classmods }) => {
        classes.entries[1]!.group = group;
        classmods[7]![71] = 1000;
      });
      await run();
      expect((await file()).bases[JEWEL_KEY]!.pools.base!.known).toBe(known);
    },
  );

  it('has only mods of the catalog in the base pool', async () => {
    const { run, edit, file } = await setup();
    edit(({ classmods }) => {
      classmods[7]![72] = 1;
    });
    await run();
    expect((await file()).bases[JEWEL_KEY]!.pools.base).toEqual({ known: false, mods: ['Life1'] });
  });
});

/** Adds boots with so many mods that a single bad one is below the limits for all together. */
async function setupWithBoots() {
  const env = await setup();
  const names = Array.from({ length: 200 }, (_, i) => `Boots${i}`);
  env.web.edit('mods.json', (mods: Record<string, object>) => ({
    ...mods,
    ...Object.fromEntries(names.map((name) => [name, mods['Life1']])),
  }));
  env.web.edit('base_items.json', (items: Record<string, object>) => ({
    ...items,
    Shoes: { ...items['Plate'], item_class: 'Boots', name: 'Shoes' },
  }));
  env.web.edit('mods_by_base.json', (byBase: object) => ({
    ...byBase,
    Boots: {
      'str_armour,boots,default': {
        bases: ['Shoes'],
        mods: { prefix: { Life: Object.fromEntries(names.map((name) => [name, 1])) } },
      },
    },
  }));
  await env.buildCatalog();
  env.edit((data) => {
    data.items.entries.push({ id: 7, key: 'Shoes', class: 5 });
    data.classes.entries.push({ id: 5, group: 2, class: 25 });
    names.forEach((key, i) => data.mods.entries.push({ id: 1000 + i, key, group: 1 }));
    data.classmods[5] = Object.fromEntries(names.map((_, i) => [1000 + i, 500 + (i % 2)]));
  });
  return env;
}

describe('with many mods', () => {
  it('leaves out the few that the game files do not confirm', async () => {
    const { run, web, file, edit } = await setupWithBoots();
    edit(({ essences }) => (essences.byessences[1][24] = [75, 76]));
    web.edit('mods.json', (mods: Record<string, object>) => ({
      ...mods,
      Abyss1: { ...mods['Abyss1'], groups: ['Ease'] },
    }));
    await run();
    const stored = await file();
    expect(stored.bases[PLATE_KEY]!.pools).not.toHaveProperty('desecrated.mods.0');
    expect(stored.essences[1]!.outcomes).toEqual([{ mods: ['Genesis1'], bases: [PLATE_KEY] }]);
    expect(stored.mods).not.toHaveProperty('Abyss1');
  });

  it('gives a mod of the catalog no weight when its families differ', async () => {
    const { run, web, file } = await setupWithBoots();
    web.edit('mods.json', (mods: Record<string, object>) => ({
      ...mods,
      Boots7: { ...mods['Boots7'], groups: ['Ease'] },
    }));
    await run();
    expect((await file()).bases['boots-boots-str']!.pools.base).toMatchObject({
      unknown: ['Boots7'],
    });
  });

  it('refuses one base with too few weights', async () => {
    const { run, edit } = await setupWithBoots();
    edit(({ classmods }) => (classmods[4]![73] = 1));
    await expect(run()).rejects.toThrow(`only 2 of 3 mods of ${PLATE_KEY} have a weight`);
  });
});

describe('mod weights refuse', () => {
  it.each([401, 403, 429, 503])('HTTP %i, without another request', async (status) => {
    const { run, site, requests, pointer } = await setup();
    site.status = status;
    await expect(run()).rejects.toThrow(`HTTP ${status}`);
    expect(requests).toHaveLength(1);
    site.status = 200;
    site.dataStatus = status;
    await expect(run()).rejects.toThrow(`HTTP ${status}`);
    expect(requests).toHaveLength(3);
    expect(await pointer()).toBeUndefined();
  });

  it.each<[string, (data: Coe) => void, RegExp]>([
    ['thin coverage', (d) => (d.classmods[4]![73] = 1), /only 2 of 3 mods of equipment/],
    ['a missing mod', (d) => delete d.classmods[4]![73], /only 2 of 3 mods of equipment/],
    [
      'other families',
      (d) => (d.modgroups.entries[1] = { ...d.modgroups.entries[1], families: [2] } as never),
      /families/,
    ],
    [
      'weights by tag',
      (d) => (d.modgroups.entries[0] = { ...d.modgroups.entries[0], gtags: [1] } as never),
      /weights by tag/,
    ],
    [
      'an unknown influence',
      (d) => (d.modgroups.entries[0] = { ...d.modgroups.entries[0], influence: 1012 } as never),
      /unknown influence/,
    ],
    [
      'an unknown mod type',
      (d) => (d.modgroups.entries[0] = { ...d.modgroups.entries[0], type: 4 } as never),
      /unknown mod type/,
    ],
    [
      'an unknown item group',
      (d) => (d.classes.entries[0] = { id: 4, group: 16, class: 24 } as never),
      /unknown item group/,
    ],
    ['a weight of 0', (d) => (d.classmods[4]![71] = 0), /out of range/],
    [
      'a weight that is no number',
      (d) => (d.classmods[4]![71] = 'secret' as never),
      /format: weight$/,
    ],
    [
      'a base of two classes',
      (d) => (d.items.entries[1] = { id: 2, key: 'Plate2', class: 7 } as never),
      /has 2 classes/,
    ],
    [
      'one weight for a whole base',
      (d) => Object.assign(d.classmods[4]!, { 71: 1000, 72: 1000, 73: 1000 }),
      /all mods of body-armours-body-armour-str have the same weight/,
    ],
    [
      'an equipment base that the source lacks',
      (d) => (d.items.entries[0] = { id: 1, key: 'Other', class: 4 }),
      /has 0 classes/,
    ],
    [
      'Grasping Mail in the class of its base',
      (d) => (d.items.entries[1] = { id: 2, key: MAIL, class: 4 }),
      /the class of Grasping Mail has other items/,
    ],
    [
      'Grasping Mail in two classes',
      (d) => d.items.entries.push({ id: 6, key: MAIL_2, class: 4 }),
      /spread over several classes/,
    ],
    ['a missing table', (d) => delete (d as Partial<Coe>).essences, /format: essences/],
    [
      'many changed weights',
      (d) => Object.assign(d.classmods[4]!, { 71: 5, 72: 5 }),
      /2 of 6 weights changed.*accept_changes/,
    ],
    ['fewer essences', (d) => d.essences.entries.pop(), /only 1 essences.*accept_changes/],
  ])('%s, and keep the old file', async (name, change, message) => {
    const { run, edit, pointer, web, buildCatalog } = await setup();
    const { version } = await run();
    if (name === 'a base of two classes') {
      web.edit('base_items.json', (items: Record<string, object>) => ({
        ...items,
        Plate2: { ...items['Plate'], name: 'Second Vest' },
      }));
      web.edit(
        'mods_by_base.json',
        (byBase: Record<string, Record<string, { bases: string[] }>>) => {
          byBase['Body Armours']!['str_armour,body_armour,default']!.bases.push('Plate2');
          return byBase;
        },
      );
      await buildCatalog();
    }
    edit(change);
    await expect(run()).rejects.toThrow(message);
    expect((await pointer())?.version).toBe(version);
  });

  it('a big change only until the operator accepts it', async () => {
    const { run, edit, file } = await setup();
    await run();
    edit(({ classmods }) => Object.assign(classmods[4]!, { 71: 5, 72: 5 }));
    await expect(run()).rejects.toThrow('accept_changes');
    expect((await run(true)).changed).toBe(true);
    expect((await file()).bases[PLATE_KEY]!.pools.base).toMatchObject({ weights: { Life1: 5 } });
    // Accepting does not switch off the other checks.
    edit(({ classmods }) => (classmods[4]![73] = 1));
    await expect(run(true)).rejects.toThrow('equipment');
  });

  it('a page without exactly one current data file', async () => {
    const { run, site, requests } = await setup();
    for (const patch of ['1.0.1"/><script src="json/poe2/2.0/data.json?v=1', 'x']) {
      site.patch = patch;
      await expect(run()).rejects.toThrow(/the page names|not of the current patch/);
    }
    expect(requests).toHaveLength(2);
  });

  it('to run without a catalog, before any request', async () => {
    const { run, store, requests } = await setup();
    await store.delete('planner/catalogs/current.json');
    await expect(run()).rejects.toThrow('run crafting-data first');
    expect(requests).toEqual([]);
  });
});
