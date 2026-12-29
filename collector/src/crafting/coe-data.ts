/**
 * Craft of Exile's PoE2 data: the community's estimates of spawn weights, and its tables of essences,
 * omens and crafting methods. It is somebody else's script file, so it is only ever read as data, and
 * anything unexpected in it is an error: an old file is better than a wrong one.
 *
 * The messages say what was expected, never what was found: logs are public, the data is not ours.
 */
import { PublicError } from '../price-check/public-error.js';

export const COE_ORIGIN = 'https://beta.craftofexile.com';
export const COE_PAGE = `${COE_ORIGIN}/?game=poe2`;

/** What the page says it uses at the moment. */
export interface CoeRelease {
  patch: string;
  league: string;
  /** The file's time of change, as the page appends it to the address. */
  version: string;
  /** Of the site's code, which holds some of the rules. */
  codeVersion: string;
}

export const dataUrl = ({ patch }: CoeRelease): string =>
  `${COE_ORIGIN}/json/poe2/${patch}/data.json`;

export type ModType = 'prefix' | 'suffix' | 'corrupted';

export interface CoeMod {
  /** The game's internal name. CoE's own ids change with every patch, so they never leave this file. */
  name: string;
  type: ModType;
  families: string[];
  pool: PoolName;
}

export interface CoeClass {
  id: number;
  /** The site itself calls the weights of this group of items unknown. */
  weightsUnknown: boolean;
  /** Pool -> internal name -> number. 1 and the pools in `UNKNOWN_POOLS` are placeholders. */
  pools: Map<PoolName, Map<string, number>>;
}

export interface CoeItemMods {
  /** Metadata key of the essence or emotion. */
  item: string;
  /** Class id -> the mods that it can add. */
  byClass: Map<number, string[]>;
}

export interface CoeMethod {
  handler: string;
  item?: string;
  /** Only when the site has one of its own; otherwise it is the item's. */
  label?: string;
  min_mod_level?: number;
  max_item_level?: number;
  constraints?: string[];
  omens?: string[];
}

export interface CoeData {
  mods: Map<string, CoeMod>;
  classes: Map<number, CoeClass>;
  /** Metadata key -> class id. */
  classOfItem: Map<string, number>;
  essences: (CoeItemMods & { tier: string })[];
  emotions: CoeItemMods[];
  omens: { action: string; item: string }[];
  methods: CoeMethod[];
}

// ---- The site's rules ----------------------------------------------------------------------------
// Copied by hand from `gameConstants` in its package_poe2.js. See `RULES_CODE_VERSION` in mod-weights.ts.

/** `influence` of a mod group: where its mods come from. */
const POOL_OF_INFLUENCE = {
  6: 'base',
  1000: 'desecrated',
  1002: 'chronomancy',
  1003: 'soul',
  1004: 'berserking',
  1005: 'marksman',
  1006: 'decay',
  1007: 'destruction',
  1009: 'genesisTree',
  1010: 'otherworldly',
  1011: 'bloodmarked',
} as const;

export type PoolName = (typeof POOL_OF_INFLUENCE)[keyof typeof POOL_OF_INFLUENCE] | 'corrupted';

/** Left over from PoE1. Nothing in PoE2 can roll these mods. */
const DEAD_INFLUENCES: readonly number[] = [0, 1];

/** The pools whose weights the site calls unknown. */
export const UNKNOWN_POOLS: readonly PoolName[] = [
  'corrupted',
  'desecrated',
  'genesisTree',
  'otherworldly',
  'bloodmarked',
];

/** Item groups 1 to 15; from 9 on (flasks, jewels, relics, ...) the site calls the weights unknown. */
const LAST_ITEM_GROUP = 15;
const FIRST_UNKNOWN_ITEM_GROUP = 9;

/** 3 is for uniques and 1000 for sockets: neither is in a pool. */
const MOD_TYPES: Record<number, ModType | null> = {
  1: 'prefix',
  2: 'suffix',
  3: null,
  5: 'corrupted',
  1000: null,
};

const MAX_WEIGHT = 5000;

/** Of `essences.entries`: from "perfect" on, an essence can add mods that do not roll otherwise. */
const ESSENCE_TIERS = ['lesser', 'normal', 'greater', 'perfect', 'corrupted', 'alloy'];
const FIRST_OWN_MODS_TIER = 3;

// ---- The page ------------------------------------------------------------------------------------

export function parseCoePage(html: string): CoeRelease {
  const only = (pattern: RegExp, what: string): RegExpMatchArray => {
    const found = [...html.matchAll(pattern)];
    if (found.length !== 1) throw new PublicError(`the page names ${found.length} ${what}, not 1`);
    return found[0]!;
  };
  const [, patch, version] = only(/json\/poe2\/([0-9.]+)\/data\.json\?v=(\d+)/g, 'data files');
  const [, codeVersion] = only(/package_poe2\.js\?v=(\d+)/g, 'code packages');
  const [, constants] = only(/id=['"]coeConstants['"][^>]*>([^<]*)</g, 'lists of constants');
  const core = record(record(parseJson(constants!, 'constants'), 'constants')['core'], 'core');
  if (core['currentPatch'] !== patch) {
    throw new PublicError('the data file on the page is not of the current patch');
  }
  const league = list(core['patches'], 'patches')
    .map((entry) => record(entry, 'patch'))
    .find((entry) => entry['number'] === patch)?.['league'];
  return {
    patch: patch!,
    version: version!,
    codeVersion: codeVersion!,
    league: typeof league === 'string' ? league : '',
  };
}

// ---- The data ------------------------------------------------------------------------------------

export function parseCoeData(script: string): CoeData {
  const json = /^\s*coedata\s*=([^]*?);?\s*$/.exec(script)?.[1];
  if (json === undefined) throw new PublicError('the data does not start with "coedata="');
  const data = record(parseJson(json, 'data'), 'data');

  const familyNames = names(data, 'families');
  const itemNames = names(data, 'items');
  const groups = byId(data, 'modgroups', (entry) => parseGroup(entry, familyNames));
  /** Mod id -> mod; null for one that is in no pool of ours. */
  const mods = byId(data, 'mods', (entry): CoeMod | null => {
    const group = lookUp(groups, entry['group'], 'mod group');
    return group && { name: text(entry['key'], 'mod key'), ...group };
  });

  const itemClasses = new Map<number, number>();
  const classMods = record(data['classmods'], 'classmods');
  const classes = byId(data, 'classes', (entry, id): CoeClass => {
    const group = int(entry['group'], 'item group');
    if (group < 1 || group > LAST_ITEM_GROUP) throw new PublicError('unknown item group');
    itemClasses.set(id, int(entry['class'], 'item class'));
    const pools: CoeClass['pools'] = new Map();
    for (const [modId, value] of Object.entries(record(classMods[id] ?? {}, 'class mods'))) {
      const mod = lookUp(mods, Number(modId), 'mod');
      const weight = int(value, 'weight');
      if (weight < 1 || weight > MAX_WEIGHT) throw new PublicError('a weight is out of range');
      if (!mod) continue;
      if (!pools.has(mod.pool)) pools.set(mod.pool, new Map());
      pools.get(mod.pool)!.set(mod.name, weight);
    }
    return { id, weightsUnknown: group >= FIRST_UNKNOWN_ITEM_GROUP, pools };
  });

  const inPools = [...mods.values()].filter((mod) => mod !== null);
  return {
    mods: new Map(inPools.map((mod) => [mod.name, mod])),
    classes,
    classOfItem: new Map(
      entries(data, 'items').flatMap((entry) =>
        // Currencies and the like have none.
        classes.has(entry['class'] as number)
          ? [[text(entry['key'], 'item key'), entry['class'] as number]]
          : [],
      ),
    ),
    essences: parseEssences(data, mods, classMods, itemClasses, itemNames),
    emotions: parseEmotions(data, mods, itemNames),
    omens: list(methodsOf(data, 'omens')['entries'], 'omens').map((value) => {
      const entry = record(value, 'omen');
      return {
        action: text(entry['action'], 'omen action'),
        item: lookUp(itemNames, entry['item'], 'item'),
      };
    }),
    methods: parseMethods(record(data['methods'], 'methods')['crafting'], itemNames),
  };
}

function parseGroup(entry: Json, familyNames: Map<number, string>): Omit<CoeMod, 'name'> | null {
  // They would multiply the weight by the item's tags. PoE2 has none so far.
  if (list(entry['gtags'], 'gtags').length + list(entry['gvals'], 'gvals').length > 0) {
    throw new PublicError('a mod group has weights by tag, which are not supported');
  }
  const type = MOD_TYPES[int(entry['type'], 'mod type')];
  if (type === undefined) throw new PublicError('unknown mod type');
  const influence = int(entry['influence'], 'influence');
  const pool = (POOL_OF_INFLUENCE as Record<number, PoolName>)[influence];
  if (!pool && !DEAD_INFLUENCES.includes(influence)) throw new PublicError('unknown influence');
  if (type === null || !pool) return null;
  const families = list(entry['families'], 'families').map((id) =>
    lookUp(familyNames, id, 'family'),
  );
  return { type, families, pool: type === 'corrupted' ? 'corrupted' : pool };
}

type Mods = Map<number, CoeMod | null>;

function modName(mods: Mods, id: unknown): string {
  const mod = lookUp(mods, id, 'mod');
  if (!mod) throw new PublicError('an essence or emotion adds a mod that is in no pool');
  return mod.name;
}

/** As the site does it: `byessences` lists too much, and the other two tables say what is real. */
function parseEssences(
  data: Json,
  mods: Mods,
  classMods: Json,
  itemClasses: Map<number, number>,
  itemNames: Map<number, string>,
): CoeData['essences'] {
  const essences = record(data['essences'], 'essences');
  const table = (name: string): Json => record(essences[name], `essences.${name}`);
  const byEssence = table('byessences');
  const ofItemClass = table('classmods');
  const ofClass = table('basemods');
  const has = (from: Json, key: number, modId: unknown): boolean =>
    from[key] !== undefined && record(from[key], 'essence mods')[String(modId)] !== undefined;

  return entries(data, 'essences').map((entry) => {
    const type = int(entry['type'], 'essence type');
    const tier = ESSENCE_TIERS[type];
    if (tier === undefined) throw new PublicError('unknown essence type');
    const listed = record(byEssence[int(entry['id'], 'essence id')] ?? {}, 'mods of an essence');
    const byClass = new Map<number, string[]>();
    for (const [classId, itemClass] of itemClasses) {
      const added = list(listed[itemClass] ?? [], 'mods of an essence').filter(
        (modId) =>
          type >= FIRST_OWN_MODS_TIER ||
          has(ofItemClass, itemClass, modId) ||
          (has(ofClass, classId, modId) && has(classMods, classId, modId)),
      );
      if (added.length > 0)
        byClass.set(
          classId,
          added.map((id) => modName(mods, id)),
        );
    }
    return { item: lookUp(itemNames, entry['item'], 'item'), tier, byClass };
  });
}

function parseEmotions(
  data: Json,
  mods: Mods,
  itemNames: Map<number, string>,
): CoeData['emotions'] {
  const items = record(record(data['emotions'], 'emotions')['items'], 'emotions.items');
  return Object.entries(items).map(([itemId, value]) => ({
    item: lookUp(itemNames, Number(itemId), 'item'),
    byClass: new Map(
      Object.entries(record(value, 'mods of an emotion')).map(([classId, ids]) => [
        Number(classId),
        list(ids, 'mods of an emotion').map((id) => modName(mods, id)),
      ]),
    ),
  }));
}

/** The tree of the site's menu, flat. What a branch demands counts for everything below it. */
function parseMethods(branch: unknown, itemNames: Map<number, string>): CoeMethod[] {
  return list(branch, 'methods').flatMap((value) => {
    const entry = record(value, 'method');
    const strings = (field: 'constraints' | 'omens'): string[] =>
      list(entry[field] ?? [], field).map((name) => text(name, field));
    const methods: CoeMethod[] = [];
    if (typeof entry['handler'] === 'string') {
      const method: CoeMethod = { handler: entry['handler'] };
      // A few have a picture in place of an item.
      if (typeof entry['item'] === 'number') method.item = lookUp(itemNames, entry['item'], 'item');
      if (typeof entry['label'] === 'string') method.label = entry['label'];
      for (const property of list(entry['properties'] ?? [], 'properties')) {
        const { key, value: number } = record(property, 'property');
        if (key !== 'min_mod_level' && key !== 'max_item_level') {
          throw new PublicError('unknown property of a method');
        }
        method[key] = int(number, key);
      }
      methods.push(method);
    }
    // Some name a generator of the site here, for the lists that are read above.
    if (Array.isArray(entry['elements']))
      methods.push(...parseMethods(entry['elements'], itemNames));
    for (const field of ['constraints', 'omens'] as const) {
      const own = strings(field);
      if (own.length === 0) continue;
      for (const method of methods) {
        method[field] = [...new Set([...(method[field] ?? []), ...own])].sort();
      }
    }
    return methods;
  });
}

// ---- Reading what has no type --------------------------------------------------------------------

type Json = Record<string, unknown>;

const wrong = (what: string): PublicError => new PublicError(`unexpected format: ${what}`);

/** An error of `JSON.parse` quotes the text. */
function parseJson(json: string, what: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    throw new PublicError(`the ${what} are not JSON`);
  }
}

function record(value: unknown, what: string): Json {
  // PHP writes an empty table as a list.
  if (Array.isArray(value) && value.length === 0) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw wrong(what);
  return value as Json;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw wrong(what);
  return value;
}

function int(value: unknown, what: string): number {
  if (!Number.isInteger(value)) throw wrong(what);
  return value as number;
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '') throw wrong(what);
  return value;
}

function lookUp<T>(map: Map<number, T>, id: unknown, what: string): T {
  if (!map.has(id as number)) throw new PublicError(`the data names an unknown ${what}`);
  return map.get(id as number)!;
}

const methodsOf = (data: Json, name: string): Json =>
  record(record(data['methods'], 'methods')[name], `methods.${name}`);

function entries(data: Json, table: string): Json[] {
  const found = list(record(data[table], table)['entries'], `${table}.entries`);
  if (found.length === 0) throw wrong(`${table}.entries`);
  return found.map((entry) => record(entry, `entry of ${table}`));
}

function byId<T>(data: Json, table: string, read: (entry: Json, id: number) => T): Map<number, T> {
  return new Map(
    entries(data, table).map((entry) => {
      const id = int(entry['id'], `id in ${table}`);
      return [id, read(entry, id)];
    }),
  );
}

const names = (data: Json, table: string): Map<number, string> =>
  byId(data, table, (entry) => text(entry['key'], `key in ${table}`));
