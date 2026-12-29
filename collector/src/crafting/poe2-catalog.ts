/**
 * PoE2's bases and what can roll on them. PoE2's game files hold no spawn weights, only whether a
 * mod can roll, so nothing here may look like a weight: RePoE's `mods_by_base` gives the required
 * level in its place.
 */
import { PublicError } from '../price-check/public-error.js';
import type { GameMods } from './game-mods.js';
import { modTypeOf, POE2_MAX_STATS, statIdOf, visibleStats } from './mod-identity.js';
import type {
  RepoeBaseItems,
  RepoeMod,
  RepoeMods,
  RepoeModsByBase,
  RepoeTranslation,
} from './repoe.js';
import { Poe2StatText } from './stat-text.js';
import { ordinal, ordinalIgnoreCase, slug } from './text.js';
import {
  tradeRange,
  tradeStatFinder,
  type TextPart,
  type TradeRange,
  type TradeStats,
} from './trade-ids.js';

export interface Poe2Tier {
  name: string;
  /** The first number of the label, in the label's unit; without a number, the stat's value. */
  min: number;
  max: number;
  ilvl: number;
  internalName: string;
  /** What a search of the trade site has to ask for, one per `tradeStatIds`. Left out when it is not known. */
  tradeRanges?: TradeRange[];
}

export interface Poe2Line {
  /** Null when nothing can ask for the mod (corrupted implicits). */
  statId: string | null;
  label: string;
  modType: string;
  group: string;
  tags: string[];
  tradeStatIds?: string[];
  /** From worst to best. */
  tiers: Poe2Tier[];
}

export interface Poe2Base {
  key: string;
  label: string;
  group: string;
  baseNames: string[];
  pools: Record<string, Poe2Line[]>;
}

export interface Poe2Index {
  schema: 1;
  weights: false;
  builtAt: string;
  groups: {
    name: string;
    /** `pools` are the names of the pools in `bases/<key>.json`. */
    bases: { key: string; label: string; baseNames: string[]; pools: string[] }[];
  }[];
}

export interface Poe2CatalogInput {
  mods: RepoeMods;
  modsByBase: RepoeModsByBase;
  baseItems: RepoeBaseItems;
  /** One list per file of `POE2_TRANSLATIONS`. */
  translations: Record<Poe2TranslationFile, RepoeTranslation[]>;
  tradeStats: TradeStats | undefined;
  gameMods: GameMods | undefined;
}

export type Poe2TranslationFile = 'stat' | 'endgame_map' | 'tablet' | 'sanctum_relic';

// Ours, not RePoE's: look at these tables when a patch adds item classes or tags.

const ATTRIBUTES: Record<string, string> = {
  str_armour: 'STR',
  dex_armour: 'DEX',
  int_armour: 'INT',
  str_dex_armour: 'STR/DEX',
  str_int_armour: 'STR/INT',
  dex_int_armour: 'DEX/INT',
  str_dex_int_armour: 'STR/DEX/INT',
};

/** Wands and staves of one element roll only that element's spell mods. */
const ELEMENTS: Record<string, string> = {
  fire_implicit_skill: 'Fire',
  cold_implicit_skill: 'Cold',
  lightning_implicit_skill: 'Lightning',
  physical_implicit_skill: 'Physical',
  chaos_implicit_skill: 'Chaos',
};

interface CraftableClass {
  group: string;
  label: string;
  /**
   * Tag -> what it adds to the label, in the order of display. Without the field, all bases of the
   * class roll the same mods. "name" makes every base its own entry, named after itself.
   */
  variants?: Record<string, string> | 'name';
  /** A base without a variant tag is a leftover of the game files that nobody can craft. */
  variantRequired?: true;
  /** File with the class's own texts; the general one comes after it. */
  texts?: Poe2TranslationFile;
}

const ARMOUR = { variants: ATTRIBUTES, variantRequired: true } as const;

/** In the order of display. A class that is not here cannot be crafted, or is not in the game. */
const CLASSES: Record<string, CraftableClass> = {
  'Body Armour': { group: 'Body Armours', label: 'Body Armour', ...ARMOUR },
  Boots: { group: 'Boots', label: 'Boots', ...ARMOUR },
  Gloves: { group: 'Gloves', label: 'Gloves', ...ARMOUR },
  Helmet: { group: 'Helmets', label: 'Helmet', ...ARMOUR },
  TowerShield: {
    group: 'Offhands',
    label: 'Tower Shield',
    variants: { str_shield: '' },
    variantRequired: true,
  },
  Targe: { group: 'Offhands', label: 'Targe' },
  CrestShield: { group: 'Offhands', label: 'Crest Shield' },
  Buckler: { group: 'Offhands', label: 'Buckler' },
  Focus: { group: 'Offhands', label: 'Focus' },
  Quiver: { group: 'Offhands', label: 'Quiver' },
  Amulet: { group: 'Jewellery', label: 'Amulet' },
  Ring: { group: 'Jewellery', label: 'Ring' },
  Belt: { group: 'Jewellery', label: 'Belt' },
  'One Hand Mace': { group: 'One-Handed Weapons', label: 'One Hand Mace' },
  'One Hand Sword': { group: 'One-Handed Weapons', label: 'One Hand Sword' },
  'One Hand Axe': { group: 'One-Handed Weapons', label: 'One Hand Axe' },
  Spear: { group: 'One-Handed Weapons', label: 'Spear' },
  Flail: { group: 'One-Handed Weapons', label: 'Flail' },
  Dagger: { group: 'One-Handed Weapons', label: 'Dagger' },
  Claw: { group: 'One-Handed Weapons', label: 'Claw' },
  Sceptre: { group: 'One-Handed Weapons', label: 'Sceptre' },
  Wand: { group: 'One-Handed Weapons', label: 'Wand', variants: ELEMENTS },
  'Two Hand Mace': { group: 'Two-Handed Weapons', label: 'Two Hand Mace' },
  'Two Hand Sword': { group: 'Two-Handed Weapons', label: 'Two Hand Sword' },
  'Two Hand Axe': { group: 'Two-Handed Weapons', label: 'Two Hand Axe' },
  Warstaff: { group: 'Two-Handed Weapons', label: 'Quarterstaff' },
  Bow: { group: 'Two-Handed Weapons', label: 'Bow' },
  Crossbow: { group: 'Two-Handed Weapons', label: 'Crossbow', variants: { cannon: 'Cannon' } },
  TrapTool: { group: 'Two-Handed Weapons', label: 'Trap' },
  Talisman: { group: 'Two-Handed Weapons', label: 'Talisman' },
  Staff: { group: 'Two-Handed Weapons', label: 'Staff', variants: ELEMENTS },
  LifeFlask: { group: 'Flasks', label: 'Life Flask' },
  ManaFlask: { group: 'Flasks', label: 'Mana Flask' },
  UtilityFlask: { group: 'Charms', label: 'Charm' },
  Jewel: { group: 'Jewels', label: 'Jewel', variants: 'name' },
  Map: {
    group: 'Waystones',
    label: 'Waystone',
    variants: {
      map_key_low: 'Tiers 1-5',
      map_key_medium: 'Tiers 6-10',
      map_key_high: 'Tiers 11-15',
      map_key_highest: 'Tier 16',
    },
    variantRequired: true,
    texts: 'endgame_map',
  },
  TowerAugmentation: { group: 'Tablets', label: 'Tablet', variants: 'name', texts: 'tablet' },
  Relic: {
    group: 'Relics',
    label: 'Relic',
    variants: {
      small_sanctum_relic: 'Small',
      medium_sanctum_relic: 'Medium',
      large_sanctum_relic: 'Large',
    },
    texts: 'sanctum_relic',
  },
};

const POOLS: Record<string, string> = { prefix: 'Base', suffix: 'Base', corrupted: 'Corrupted' };
/**
 * What only bones add. `mods_by_base` leaves these out, but their spawn tags say which items can get them. Mods that
 * only an essence or alloy adds have no such tags, and nothing in RePoE says which item gets which. So they are
 * in no pool, but in `lines` of the estimated weights, whose source knows it.
 */
const DESECRATED = 'Desecrated';
const POOL_NAMES = [...new Set(Object.values(POOLS)), DESECRATED];

interface LineBuild {
  statId: string | null;
  modType: string;
  group: string;
  tags: Set<string>;
  tiers: Map<string, Poe2Tier & { label: string; parts: TextPart[] }>;
}

interface BaseBuild {
  key: string;
  label: string;
  group: string;
  rank: number;
  baseNames: Set<string>;
  /** Pool -> line key -> line. */
  pools: Map<string, Map<string, LineBuild>>;
}

/** The bases in the order of display. */
export function buildPoe2Bases(input: Poe2CatalogInput): Poe2Base[] {
  const bases = new Map<string, BaseBuild>();
  const texts = textsByClass(input.translations);
  const desecrated = Object.entries(input.mods).filter(
    ([, mod]) => mod.domain === 'desecrated' && ['prefix', 'suffix'].includes(mod.generation_type),
  );
  for (const { itemClass, label, tags, items, mods } of craftableBases(input)) {
    const base = openBase(bases, itemClass, label);
    for (const { name } of items) base.baseNames.add(name);
    for (const [pool, groups] of Object.entries(mods)) {
      const poolName = POOLS[pool];
      if (poolName === undefined) continue;
      for (const [group, names] of Object.entries(groups)) {
        for (const internalName of Object.keys(names)) {
          addToPool(base, poolName, group, internalName, input, texts(itemClass));
        }
      }
    }
    for (const [internalName, mod] of desecrated) {
      if (!canSpawn(mod, tags)) continue;
      // `mods_by_base` groups by the type too.
      addToPool(base, DESECRATED, mod.type, internalName, input, texts(itemClass));
    }
  }
  const explicit = tradeStatFinder(input.tradeStats);
  const ofBones = tradeStatFinder(input.tradeStats, 'desecrated');
  const findStat = (pool: string): FindStat => (pool === DESECRATED ? ofBones : explicit);
  return [...bases.values()]
    .sort((a, b) => a.rank - b.rank || ordinalIgnoreCase(a.label, b.label))
    .map((base) => finishBase(base, findStat));
}

/** The first entry whose tag the item has decides. */
const canSpawn = ({ spawn_weights }: RepoeMod, tags: readonly string[]): boolean =>
  (spawn_weights.find(({ tag }) => tags.includes(tag))?.weight ?? 0) > 0;

interface BaseItem {
  /** Metadata key. */
  id: string;
  name: string;
}

/** Each set of items with the same mods, with the class and the label of the base they belong to. */
function* craftableBases({
  modsByBase,
  baseItems,
}: Pick<Poe2CatalogInput, 'modsByBase' | 'baseItems'>): Generator<{
  itemClass: string;
  label: string;
  tags: string[];
  items: BaseItem[];
  mods: RepoeModsByBase[string][string]['mods'];
}> {
  for (const variants of Object.values(modsByBase)) {
    for (const [signature, { bases, mods }] of Object.entries(variants)) {
      const items = bases
        .flatMap((id) => (baseItems[id] ? [{ id, ...baseItems[id] }] : []))
        .filter((item) => item.release_state === 'released' && item.name !== '');
      const itemClass = items[0]?.item_class ?? '';
      if (!Object.hasOwn(CLASSES, itemClass)) continue;
      const tags = signature.split(',');
      // Placeholders such as "Energy Blade". Jewels carry the tag although they drop.
      if (tags.includes('not_for_sale') && itemClass !== 'Jewel') continue;
      for (const [label, own] of baseLabels(CLASSES[itemClass]!, tags, items)) {
        yield { itemClass, label, tags, items: own, mods };
      }
    }
  }
}

/** Key of a base -> its items. */
export function poe2BaseItems(
  input: Pick<Poe2CatalogInput, 'modsByBase' | 'baseItems'>,
): Map<string, BaseItem[]> {
  const found = new Map<string, BaseItem[]>();
  for (const { itemClass, label, items } of craftableBases(input)) {
    const key = baseKey(itemClass, label);
    found.set(key, [...(found.get(key) ?? []), ...items.map(({ id, name }) => ({ id, name }))]);
  }
  return found;
}

/** A mod that only a currency adds to some bases, as a line of its own. */
export function poe2CraftedLines(
  input: Poe2CatalogInput,
  /** Mod -> keys of these bases. */
  wanted: ReadonlyMap<string, readonly string[]>,
): Map<string, Poe2Line> {
  const classes = new Map<string, string>();
  for (const { itemClass, label } of craftableBases(input)) {
    classes.set(baseKey(itemClass, label), itemClass);
  }
  const texts = textsByClass(input.translations);
  const findStat = tradeStatFinder(input.tradeStats, 'crafted');
  const lines = new Map<string, Poe2Line>();
  for (const [internalName, keys] of wanted) {
    const mod = modOf(input.mods, internalName);
    // Some classes have texts of their own. So far no essence works on one of these.
    const read = [...new Set(keys.map((key) => texts(classes.get(key) ?? '')))].map((text) => {
      const line = openLine(mod, internalName, mod.type, input, text);
      addTier(line, mod, internalName, input, text);
      return finishLine(line, findStat);
    });
    if (new Set(read.map((line) => JSON.stringify(line))).size > 1) {
      throw new PublicError(`${internalName} reads differently on two kinds of items`);
    }
    if (read[0]) lines.set(internalName, read[0]);
  }
  return lines;
}

const baseKey = (itemClass: string, label: string): string =>
  slug(`${CLASSES[itemClass]!.group}-${label}`);

function textsByClass(
  files: Poe2CatalogInput['translations'],
): (itemClass: string) => Poe2StatText {
  const general = new Poe2StatText([files.stat]);
  const special = new Map<string, Poe2StatText>();
  for (const [itemClass, { texts }] of Object.entries(CLASSES)) {
    if (texts) special.set(itemClass, new Poe2StatText([files[texts], files.stat]));
  }
  return (itemClass) => special.get(itemClass) ?? general;
}

/** The labels this signature's items belong to, with the items. */
function baseLabels(
  itemClass: CraftableClass,
  tags: readonly string[],
  items: BaseItem[],
): [string, BaseItem[]][] {
  const { label, variants, variantRequired } = itemClass;
  if (variants === 'name') return items.map((item) => [item.name, [item]]);
  const tag = Object.keys(variants ?? {}).find((candidate) => tags.includes(candidate));
  if (tag === undefined) return variantRequired ? [] : [[label, items]];
  const suffix = variants![tag];
  return [[suffix ? `${label} (${suffix})` : label, items]];
}

function openBase(bases: Map<string, BaseBuild>, itemClass: string, label: string): BaseBuild {
  const { group, variants } = CLASSES[itemClass]!;
  const key = baseKey(itemClass, label);
  let base = bases.get(key);
  if (!base) {
    const suffix = /\((.+)\)$/.exec(label)?.[1] ?? '';
    const variantRank = typeof variants === 'object' ? Object.values(variants).indexOf(suffix) : -1;
    const rank = Object.keys(CLASSES).indexOf(itemClass) * 100 + variantRank;
    base = { key, label, group, rank, baseNames: new Set(), pools: new Map() };
    bases.set(key, base);
  }
  return base;
}

function modOf(mods: RepoeMods, internalName: string): RepoeMod {
  const mod = Object.hasOwn(mods, internalName) ? mods[internalName] : undefined;
  if (!mod) throw new Error(`mods.json lacks "${internalName}", which mods_by_base.json names`);
  return mod;
}

type LineInput = Pick<Poe2CatalogInput, 'gameMods'>;

const shownStats = (
  mod: RepoeMod,
  internalName: string,
  { gameMods }: LineInput,
  text: Poe2StatText,
): ReturnType<typeof visibleStats> =>
  visibleStats(internalName, mod, gameMods, text.knows, POE2_MAX_STATS);

function openLine(
  mod: RepoeMod,
  internalName: string,
  group: string,
  input: LineInput,
  text: Poe2StatText,
): LineBuild {
  const statId = statIdOf(mod, shownStats(mod, internalName, input, text), input.gameMods);
  return { statId, modType: modTypeOf(mod), group, tags: new Set(), tiers: new Map() };
}

function addToPool(
  base: BaseBuild,
  poolName: string,
  group: string,
  internalName: string,
  input: Poe2CatalogInput,
  text: Poe2StatText,
): void {
  const mod = modOf(input.mods, internalName);
  const opened = openLine(mod, internalName, group, input, text);
  let pool = base.pools.get(poolName);
  if (!pool) base.pools.set(poolName, (pool = new Map()));
  const lineKey = opened.statId ?? internalName;
  const line = pool.get(lineKey) ?? opened;
  pool.set(lineKey, line);
  addTier(line, mod, internalName, input, text);
}

function addTier(
  line: LineBuild,
  mod: RepoeMod,
  internalName: string,
  input: LineInput,
  text: Poe2StatText,
): void {
  const stats = shownStats(mod, internalName, input, text);
  for (const tag of mod.implicit_tags) line.tags.add(tag);
  // All stats, not only the visible ones: the line should read as it does in the game.
  const { label, range, parts } = text.line(mod.stats);
  line.tiers.set(internalName, {
    label: label || internalName,
    parts,
    name: mod.name,
    min: range?.min ?? stats[0]?.min ?? 0,
    max: range?.max ?? stats[0]?.max ?? 0,
    ilvl: mod.required_level,
    internalName,
  });
}

type FindStat = ReturnType<typeof tradeStatFinder>;

function finishBase(base: BaseBuild, findStat: (pool: string) => FindStat): Poe2Base {
  const pools: Poe2Base['pools'] = {};
  for (const name of POOL_NAMES) {
    const lines = base.pools.get(name);
    if (!lines) continue;
    pools[name] = [...lines.values()]
      .map((line) => finishLine(line, findStat(name)))
      .sort((a, b) => ordinalIgnoreCase(a.label, b.label));
  }
  return {
    key: base.key,
    label: base.label,
    group: base.group,
    baseNames: [...base.baseNames].sort(ordinalIgnoreCase),
    pools,
  };
}

/** The same ids for every tier of a line, or a tier gets no ranges. */
function rangesOf(
  parts: readonly TextPart[],
  ids: readonly string[],
  findStat: FindStat,
): { tradeRanges?: TradeRange[] } {
  const found = parts.flatMap((part) => {
    const stat = findStat(part);
    return stat === undefined ? [] : [{ id: stat.id, range: tradeRange(part, stat.text) }];
  });
  const tradeRanges = found.flatMap(({ range }) => (range === undefined ? [] : [range]));
  const fits =
    ids.length > 0 &&
    tradeRanges.length === ids.length &&
    found.length === ids.length &&
    found.every(({ id }, i) => id === ids[i]);
  return fits ? { tradeRanges } : {};
}

function finishLine(line: LineBuild, findStat: FindStat): Poe2Line {
  const tiers = [...line.tiers.values()].sort(
    (a, b) => a.ilvl - b.ilvl || a.min - b.min || a.max - b.max,
  );
  // The worst tier may read "an additional bolt", the best one "# additional bolts".
  const { label, parts } = tiers.at(-1)!;
  const ids = [...new Set(parts.flatMap((part) => findStat(part)?.id ?? []))];
  return {
    statId: line.statId,
    label,
    modType: line.modType,
    group: line.group,
    tags: [...line.tags].sort(ordinal),
    ...(ids.length > 0 ? { tradeStatIds: ids } : {}),
    tiers: tiers.map(({ name, min, max, ilvl, internalName, parts: own }) => ({
      name,
      min,
      max,
      ilvl,
      internalName,
      ...rangesOf(own, ids, findStat),
    })),
  };
}

export function poe2Index(bases: readonly Poe2Base[], builtAt: string): Poe2Index {
  const groups: Poe2Index['groups'] = [];
  for (const { key, label, group, baseNames, pools } of bases) {
    let entry = groups.find(({ name }) => name === group);
    if (!entry) groups.push((entry = { name: group, bases: [] }));
    entry.bases.push({ key, label, baseNames, pools: Object.keys(pools) });
  }
  return { schema: 1, weights: false, builtAt, groups };
}
