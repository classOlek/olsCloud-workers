/** Small files in the shapes of the public sources, for the tests of both games. */
import { gzipSync } from 'node:zlib';
import { repoeUrl, POE1_SOURCES, POE2_SOURCES } from './sources.js';
import type { Web, WebFile } from './web.js';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const mod = (
  name: string,
  generation_type: string,
  required_level: number,
  stats: [id: string, min: number, max: number][],
  text: string | null = null,
): object => ({
  domain: 'item',
  generation_type,
  groups: [],
  implicit_tags: ['life'],
  name,
  required_level,
  spawn_weights: [],
  adds_tags: [],
  type: name,
  stats: stats.map(([id, min, max]) => ({ id, min, max })),
  text,
});

const form = (string: string, format: string, negated = false): object => ({
  condition: [{ min: negated ? null : 1, max: negated ? -1 : null, negated: null }],
  format: [format],
  index_handlers: [negated ? ['negate'] : []],
  string,
});

const item = (
  item_class: string,
  name: string,
  art: string,
  release_state = 'released',
): object => ({
  item_class,
  name,
  release_state,
  implicits: [],
  tags: [],
  visual_identity: { dds_file: art },
});

const TRANSLATIONS = [
  { ids: ['base_maximum_life'], English: [form('{0} to maximum Life', '+#')] },
  {
    ids: ['base_reservation_+%'],
    English: [
      form('{0}% increased [Reservation|Reservation]', '#'),
      form('{0}% reduced Reservation', '#', true),
    ],
  },
];

export const TRADE_STATS = JSON.stringify({
  result: [
    {
      id: 'explicit',
      label: 'Explicit',
      entries: [
        { id: 'explicit.life', text: '# to maximum Life' },
        { id: 'explicit.reservation', text: '#% increased Reservation' },
        { id: 'explicit.fork', text: 'Socketed Gems are Supported by Level # Fork' },
      ],
    },
    {
      id: 'desecrated',
      label: 'Desecrated',
      entries: [{ id: 'desecrated.life', text: '# to maximum Life' }],
    },
  ],
});

const MODS = {
  Life2: mod('Healthy', 'prefix', 10, [['base_maximum_life', 20, 29]]),
  Life1: mod('Hale', 'prefix', 1, [['base_maximum_life', 10, 19]]),
  Reservation1: mod('of Ease', 'suffix', 5, [['base_reservation_+%', -20, -10]]),
  Corrupted1: mod('', 'corrupted', 1, [['base_maximum_life', 5, 5]]),
  Fork1: mod(
    'of Forks',
    'suffix',
    68,
    [['local_display_socketed_gems_get_fork_level', 0, 0]],
    'Socketed Gems are Supported by Level 18 [SupportFork::18|Fork Support]',
  ),
  Cluster1: {
    ...mod('Notable', 'prefix', 1, [['base_maximum_life', 1, 1]]),
    domain: 'affliction_jewel',
    spawn_weights: [{ tag: 'affliction_life', weight: 100 }],
  },
};

const BASE_ITEMS = {
  Plate: item('Body Armour', 'Plate Vest', 'Art/2DItems/Armours/Plate Vest.dds'),
  Golden: item('Body Armour', 'Golden Mantle', 'Art/2DItems/Armours/Gone.dds'),
  Hidden: item('Body Armour', 'Old Vest', 'Art/2DItems/Armours/Old.dds', 'unreleased'),
  Gold: item('StackableCurrency', 'Gold', 'Art/2DItems/Gold.dds'),
  ClusterLarge: {
    ...item('Jewel', 'Large Cluster Jewel', 'Art/2DItems/Jewels/Cluster.dds'),
    tags: ['expansion_jewel_large'],
  },
};

/** PoE2's mods that only bones add. The first entry with a tag of the item decides. */
const desecrated = (
  level: number,
  spawn_weights: { tag: string; weight: number }[],
  generation = 'prefix',
): object => ({
  ...mod("Lord's", generation, level, [['base_maximum_life', 30, 39]]),
  domain: 'desecrated',
  type: 'LifeOfBones',
  implicit_tags: ['unveiled_mod'],
  spawn_weights,
});
const POE2_MODS = {
  ...MODS,
  Bone1: desecrated(65, [
    { tag: 'str_armour', weight: 1 },
    { tag: 'default', weight: 0 },
  ]),
  BoneNotOnStr: desecrated(65, [
    { tag: 'str_armour', weight: 0 },
    { tag: 'body_armour', weight: 1 },
  ]),
  BoneOther: desecrated(65, [
    { tag: 'ring', weight: 1 },
    { tag: 'default', weight: 0 },
  ]),
  BoneUnique: desecrated(65, [{ tag: 'str_armour', weight: 1 }], 'unique'),
  EssenceLife1: {
    ...mod('Essences', 'prefix', 50, [['base_maximum_life', 90, 99]]),
    spawn_weights: [{ tag: 'default', weight: 0 }],
  },
};

const UNIQUES = { 1: { visual_identity: { dds_file: 'Art/2DItems/Unique.dds' } } };

const CURRENCY = {
  default: { bases: ['Gold'], mods: { prefix: { IncreasedLife: { Life1: 1 } } } },
};

const POE1_FILES: Record<keyof typeof POE1_SOURCES, unknown> = {
  mods: MODS,
  baseItems: BASE_ITEMS,
  uniques: UNIQUES,
  modsByBase: {
    'Body Armours': {
      'str_armour,body_armour,default': {
        bases: ['Plate'],
        mods: {
          prefix: { IncreasedLife: { Life2: 500, Life1: 1000 } },
          suffix: { Reservation: { Reservation1: 100 } },
          suffix_shaper: { Fork: { Fork1: 50 } },
          corrupted: { Corrupted: { Corrupted1: 1 } },
          searing_exarch: { Eldritch: { Life1: 1 } },
        },
      },
    },
    Currency: CURRENCY,
    Jewels: {
      'expansion_jewel_large,default': {
        bases: ['ClusterLarge'],
        mods: { prefix: { IncreasedLife: { Life1: 1 } } },
      },
    },
  },
  clusterJewels: {
    ClusterLarge: {
      name: 'Large Cluster Jewel',
      passive_skills: [{ name: 'Life', tag: 'affliction_life', stat_text: ['4% increased Life'] }],
    },
  },
  fossils: {
    'Metadata/Items/Currency/CurrencyDelveCraftingLife': {
      name: 'Pristine Fossil',
      added_mods: ['Life1'],
      positive_mod_weights: [{ tag: 'life', weight: 1000 }],
      negative_mod_weights: [{ tag: 'defences', weight: 0 }],
    },
  },
  translations: TRANSLATIONS,
  heistTexts: [],
  relicTexts: [],
  atlasTexts: [],
  leaguestoneTexts: [],
  passiveTree: {
    nodes: {
      1: { name: 'Renewal', isNotable: true, stats: ['[Blind] Enemies'] },
      2: { name: 'On the tree', isNotable: true, group: 3, stats: ['x'] },
    },
  },
};

const POE2_FILES: Record<keyof typeof POE2_SOURCES, unknown> = {
  mods: POE2_MODS,
  baseItems: BASE_ITEMS,
  uniques: UNIQUES,
  modsByBase: {
    'Body Armours': {
      'str_armour,body_armour,default': {
        bases: ['Plate', 'Hidden'],
        mods: {
          prefix: { IncreasedLife: { Life2: 10, Life1: 1 } },
          suffix: { Reservation: { Reservation1: 5 } },
          corrupted: { Corrupted: { Corrupted1: 1 } },
          unique: { Unique: { Life1: 1 } },
        },
      },
      'body_armour,default': {
        bases: ['Golden'],
        mods: { prefix: { IncreasedLife: { Life1: 1 } } },
      },
    },
    Currency: CURRENCY,
  },
  stat: TRANSLATIONS,
  endgame_map: [],
  tablet: [],
  sanctum_relic: [],
};

/** Serves the files above, and an image for every art path but "Gone.dds". */
export class FakeWeb implements Web {
  readonly gets: string[] = [];
  /** URL parts whose download fails. */
  broken: string[] = [];
  private readonly files = new Map<string, string>();

  constructor(game: 'poe1' | 'poe2') {
    const [sources, files]: [Record<string, string>, Record<string, unknown>] =
      game === 'poe1' ? [POE1_SOURCES, POE1_FILES] : [POE2_SOURCES, POE2_FILES];
    for (const [name, path] of Object.entries(sources)) {
      const url = path.startsWith('https://') ? path : repoeUrl(game) + path;
      this.files.set(url, JSON.stringify(files[name]));
    }
  }

  /** Changes one source file, named by the end of its URL. */
  edit(path: string, change: (json: never) => unknown): void {
    const url = [...this.files.keys()].find((key) => key.endsWith(`/${path}`))!;
    this.files.set(url, JSON.stringify(change(JSON.parse(this.files.get(url)!) as never)));
  }

  etag(url: string): Promise<string> {
    const text = this.files.get(url);
    return text === undefined ? Promise.reject(new Error(`${url}: 404`)) : Promise.resolve(text);
  }

  get(url: string): Promise<WebFile | undefined> {
    this.gets.push(url);
    if (this.broken.some((part) => url.includes(part))) {
      return Promise.reject(new Error(`${url}: HTTP 503`));
    }
    const text = this.files.get(url);
    if (text !== undefined) return Promise.resolve({ etag: text, body: encode(text) });
    if (!url.endsWith('.webp') || url.endsWith('/Gone.webp')) return Promise.resolve(undefined);
    return Promise.resolve({ etag: url, body: encode(`RIFF0000WEBP${url}`) });
  }

  /** The names of the images asked for since the last call. */
  takeImages(): string[] {
    const images = this.gets.filter((url) => url.endsWith('.webp'));
    this.gets.length = 0;
    return images.map((url) => url.slice(url.lastIndexOf('/') + 1)).sort();
  }
}

/** `inputs/game-mods.json.gz` with these rows. */
export const gameMods = (
  mods: unknown[],
  statIds: Record<string, string> = {},
  game = 'poe1',
): Uint8Array => gzipSync(JSON.stringify({ schema: 1, game, builtAt: 'x', mods, statIds }));
