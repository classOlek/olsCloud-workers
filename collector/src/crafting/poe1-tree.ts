/**
 * PoE1's `mod_tree.json`: group -> base -> pool -> mod line -> tiers, laid out like Craft of Exile.
 * A port of `ModDumpService.Compute` of olsCloud-agent, which built the same file inside a running
 * bot. `scripts/check-poe1-parity.ts` compares the two.
 */
import type { GameMods } from './game-mods.js';
import { restoreGemStats } from './gem-stats.js';
import { modTypeOf, POE1_MAX_STATS, statIdOf, visibleStats } from './mod-identity.js';
import type {
  RepoeBaseItems,
  RepoeClusterJewels,
  RepoeMods,
  RepoeModsByBase,
  RepoeTranslation,
} from './repoe.js';
import { Poe1StatText } from './stat-text.js';
import { ordinal, ordinalIgnoreCase, slug, spacedClass } from './text.js';
import { tradeIdsFor, tradeStatIndex, withoutMarkup, type TradeStats } from './trade-ids.js';

export interface TreeTier {
  name: string;
  min: number;
  max: number;
  weight: number;
  ilvl: number;
  internalName: string;
}

export interface TreeLine {
  /** Null when nothing can ask for the mod (corrupted implicits). */
  statId: string | null;
  label: string;
  modType: string;
  group: string;
  joinMiss: boolean;
  tags: string[];
  tiers: TreeTier[];
  tradeStatIds?: string[];
  notableStats?: string[];
  notableReminder?: string[];
}

export interface TreeCluster {
  size: string;
  skill: string;
  tag: string;
  statText: string[];
}

export interface TreeBase {
  key: string;
  label: string;
  signatures: string[];
  bases: string[];
  pools: Record<string, TreeLine[]>;
  cluster?: TreeCluster;
}

export interface ModTree {
  meta: {
    source: string;
    builtAt: string;
    groups: string[];
    dpbRows: number;
    baseCount: number;
    clusterBases: number;
    modLines: number;
    joinMisses: number;
    tradeMatched: number;
  };
  tree: Record<string, { bases: TreeBase[] }>;
}

/** Cluster jewel notable -> what it grants. */
export type Notables = Record<string, { stats: string[]; reminder: string[] }>;

export interface Poe1TreeInput {
  source: string;
  mods: RepoeMods;
  modsByBase: RepoeModsByBase;
  baseItems: RepoeBaseItems;
  clusterJewels: RepoeClusterJewels;
  translations: RepoeTranslation[];
  /** Texts of heist gear, relics and maps. */
  specialTranslations: RepoeTranslation[];
  notables: Notables;
  tradeStats: TradeStats;
  gameMods: GameMods | undefined;
}

// The tables below are ours, not RePoE's: look at them when a patch adds item classes or tags.

/** Tags that make a variant of a base. All others are ignored, or maps would be 285 bases. */
const VARIANT_BY_TAG: Record<string, string> = {
  str_armour: 'STR',
  dex_armour: 'DEX',
  int_armour: 'INT',
  str_dex_armour: 'STR/DEX',
  str_int_armour: 'STR/INT',
  dex_int_armour: 'DEX/INT',
  str_dex_int_armour: 'STR/DEX/INT',
  ward_armour: 'Ward',
  str_shield: 'STR',
  dex_shield: 'DEX',
  str_dex_shield: 'STR/DEX',
  str_int_shield: 'STR/INT',
  dex_int_shield: 'DEX/INT',
  focus: 'Focus',
  strjewel: 'STR',
  dexjewel: 'DEX',
  intjewel: 'INT',
  expansion_jewel_small: 'Small Cluster',
  expansion_jewel_medium: 'Medium Cluster',
  expansion_jewel_large: 'Large Cluster',
  abyss_jewel_melee: 'Melee',
  abyss_jewel_ranged: 'Ranged',
  abyss_jewel_caster: 'Caster',
  abyss_jewel_summoner: 'Summoner',
  wand_can_roll_caster_modifiers: 'Caster',
  weapon_can_roll_minion_modifiers: 'Minion',
  ring_can_roll_minion_modifiers: 'Minion',
  unset_ring: 'Unset',
  twostonering: 'Two-Stone',
  talisman: 'Talisman',
  experimental_base: 'Experimental',
};

const VARIANT_ORDER = ['STR', 'DEX', 'INT', 'STR/DEX', 'STR/INT', 'DEX/INT', 'STR/DEX/INT'];

/**
 * The classes in the tree. RePoE also lists currency, gems, quest items and leftovers of old leagues,
 * so a class that is missing here is left out.
 */
const GROUP_BY_CLASS: Record<string, string> = {
  'Body Armour': 'Body Armours',
  Boots: 'Boots',
  Gloves: 'Gloves',
  Helmet: 'Helmets',
  Shield: 'Offhands',
  Quiver: 'Offhands',
  Amulet: 'Jewellery',
  Ring: 'Jewellery',
  Belt: 'Jewellery',
  'One Hand Sword': 'One-Handed Weapons',
  'Thrusting One Hand Sword': 'One-Handed Weapons',
  'One Hand Axe': 'One-Handed Weapons',
  'One Hand Mace': 'One-Handed Weapons',
  Sceptre: 'One-Handed Weapons',
  Dagger: 'One-Handed Weapons',
  'Rune Dagger': 'One-Handed Weapons',
  Claw: 'One-Handed Weapons',
  Wand: 'One-Handed Weapons',
  'Two Hand Sword': 'Two-Handed Weapons',
  'Two Hand Axe': 'Two-Handed Weapons',
  'Two Hand Mace': 'Two-Handed Weapons',
  Bow: 'Two-Handed Weapons',
  Staff: 'Two-Handed Weapons',
  Warstaff: 'Two-Handed Weapons',
  FishingRod: 'Fishing Rods',
  LifeFlask: 'Flasks',
  ManaFlask: 'Flasks',
  HybridFlask: 'Flasks',
  UtilityFlask: 'Flasks',
  Jewel: 'Jewels',
  AbyssJewel: 'Jewels',
  Map: 'Maps',
  MapKey: 'Maps',
  HeistContract: 'Heist',
  HeistBlueprint: 'Heist',
  HeistEquipmentWeapon: 'Heist',
  HeistEquipmentTool: 'Heist',
  HeistEquipmentUtility: 'Heist',
  HeistEquipmentReward: 'Heist',
  ExpeditionLogbook: 'Expedition',
  Relic: 'Relics',
  SanctumSpecialRelic: 'Relics',
};

const CLUSTER_GROUP_BY_TAG: Record<string, string> = {
  expansion_jewel_large: 'Cluster (Large)',
  expansion_jewel_medium: 'Cluster (Medium)',
  expansion_jewel_small: 'Cluster (Small)',
};

const GROUP_ORDER = [
  'Body Armours',
  'Boots',
  'Gloves',
  'Helmets',
  'Offhands',
  'Jewellery',
  'One-Handed Weapons',
  'Two-Handed Weapons',
  'Fishing Rods',
  'Flasks',
  'Jewels',
  'Cluster (Large)',
  'Cluster (Medium)',
  'Cluster (Small)',
  'Maps',
  'Heist',
  'Expedition',
  'Relics',
];

const POOL_ORDER = [
  'Base',
  'Shaper',
  'Elder',
  'Crusader',
  'Hunter',
  'Redeemer',
  'Warlord',
  'Delve',
  'Essence',
  'Corrupted',
];

const rankIn =
  (order: readonly string[]) =>
  (name: string): number => {
    const rank = order.indexOf(name);
    return rank < 0 ? order.length : rank;
  };
const groupRank = rankIn(GROUP_ORDER);
const poolRank = rankIn(POOL_ORDER);
const variantRank = rankIn(VARIANT_ORDER);

/** Undefined for what a player cannot craft: eldritch implicits, scourge, synthesis, … */
function poolLabel(pool: string): string | undefined {
  if (pool === 'prefix' || pool === 'suffix') return 'Base';
  if (pool.endsWith('_shaper')) return 'Shaper';
  if (pool.endsWith('_elder')) return 'Elder';
  if (pool.endsWith('_crusader')) return 'Crusader';
  if (pool.endsWith('_basilisk')) return 'Hunter';
  if (pool.endsWith('_eyrie')) return 'Redeemer';
  if (pool.endsWith('_adjudicator')) return 'Warlord';
  if (pool.startsWith('delve_')) return 'Delve';
  if (pool === 'essences' || pool === 'essence') return 'Essence';
  if (pool === 'corrupted') return 'Corrupted';
  return undefined;
}

interface LineBuild {
  line: Omit<TreeLine, 'tags' | 'tiers'>;
  tags: Set<string>;
  tiers: Map<string, TreeTier>;
}
type PoolBuild = Map<string, LineBuild>;

interface BaseBuild {
  key: string;
  label: string;
  rank: number;
  signatures: Set<string>;
  baseNames: Set<string>;
  pools: Map<string, PoolBuild>;
  cluster?: TreeCluster;
}
/** Group -> base key -> base. */
type TreeBuild = Map<string, Map<string, BaseBuild>>;

function getOrAdd<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

export function buildPoe1Tree(input: Poe1TreeInput, builtAt: string): ModTree {
  const lines = new LineBuilder(input);
  const groups: TreeBuild = new Map();
  walkModsByBase(input, groups, lines);
  const clusterBases = addClusterBases(input, groups, lines);
  const tradeMatched = addTradeIds(input.tradeStats, groups);

  const names = [...groups.keys()].sort(
    (a, b) => groupRank(a) - groupRank(b) || ordinalIgnoreCase(a, b),
  );
  const tree: ModTree['tree'] = {};
  for (const name of names) {
    const bases = [...groups.get(name)!.values()].sort(
      (a, b) => a.rank - b.rank || ordinalIgnoreCase(a.label, b.label),
    );
    tree[name] = { bases: bases.map(finishBase) };
  }
  return {
    meta: {
      source: input.source,
      builtAt,
      groups: names,
      dpbRows: input.gameMods?.mods.size ?? 0,
      baseCount: names.reduce((sum, name) => sum + tree[name]!.bases.length, 0),
      clusterBases,
      modLines: lines.created,
      joinMisses: lines.unknownMods,
      tradeMatched,
    },
    tree,
  };
}

class LineBuilder {
  created = 0;
  unknownMods = 0;
  private readonly text: Poe1StatText;
  private readonly mods: RepoeMods;

  constructor(private readonly input: Poe1TreeInput) {
    const { translations, specialTranslations } = input;
    const { knows } = new Poe1StatText(translations, specialTranslations);
    const { mods, texts } = restoreGemStats(input.mods, knows);
    this.mods = mods;
    this.text = new Poe1StatText(translations, [...specialTranslations, ...texts]);
  }

  /** Adds one mod to a pool: as a new line, or as a tier of the line with the same stats. */
  addTier(pool: PoolBuild, internalName: string, weight: number, group: string): void {
    const { gameMods } = this.input;
    const mod = this.mods[internalName];
    if (!mod) this.unknownMods++;
    const stats = mod
      ? visibleStats(internalName, mod, gameMods, this.text.knows, POE1_MAX_STATS)
      : [];
    const statId = mod ? statIdOf(mod, stats, gameMods) : null;

    const build = getOrAdd(pool, statId ?? `miss:${internalName}`, () => {
      this.created++;
      return {
        line: {
          statId,
          label: this.text.line(stats) || internalName,
          modType: mod ? modTypeOf(mod) : '',
          group,
          joinMiss: !mod,
        },
        tags: new Set<string>(),
        tiers: new Map<string, TreeTier>(),
      };
    });
    for (const tag of mod?.implicit_tags ?? []) build.tags.add(tag);
    if (build.tiers.has(internalName)) return;
    build.tiers.set(internalName, {
      name: mod?.name ?? '',
      min: stats[0]?.min ?? 0,
      max: stats[0]?.max ?? 0,
      weight,
      ilvl: mod?.required_level ?? 0,
      internalName,
    });
  }
}

function walkModsByBase(input: Poe1TreeInput, groups: TreeBuild, lines: LineBuilder): void {
  for (const variants of Object.values(input.modsByBase)) {
    for (const [signature, variant] of Object.entries(variants)) {
      if (!variant.mods) continue;
      const items = (variant.bases ?? []).flatMap((id) => input.baseItems[id] ?? []);
      const itemClass = items[0]?.item_class;
      if (!itemClass || !Object.hasOwn(GROUP_BY_CLASS, itemClass)) continue;

      const found = signature.split(',').flatMap((tag) => VARIANT_BY_TAG[tag] ?? []);
      const suffix = [...new Set(found)].sort((a, b) => variantRank(a) - variantRank(b)).join('/');
      const label = spacedClass(itemClass) + (suffix && ` (${suffix})`);
      const group = GROUP_BY_CLASS[itemClass]!;
      const key = slug(`${group}-${label}`);
      const base = getOrAdd(
        getOrAdd(groups, group, () => new Map<string, BaseBuild>()),
        key,
        () => ({
          key,
          label,
          rank: suffix ? variantRank(suffix) : -1,
          signatures: new Set<string>(),
          baseNames: new Set<string>(),
          pools: new Map<string, PoolBuild>(),
        }),
      );
      base.signatures.add(signature);
      for (const item of items) if (item.name) base.baseNames.add(item.name);

      for (const [pool, modGroups] of Object.entries(variant.mods)) {
        const name = poolLabel(pool);
        if (name === undefined) continue;
        const build = getOrAdd(base.pools, name, () => new Map());
        for (const [modGroup, weights] of Object.entries(modGroups)) {
          for (const [internalName, weight] of Object.entries(weights)) {
            lines.addTier(build, internalName, weight, modGroup);
          }
        }
      }
    }
  }
}

/**
 * What rolls on a cluster jewel depends on its small passive, whose enchant adds a tag of its own.
 * `mods_by_base` knows only the fixed tags of a base, so each size and passive is built here from
 * the spawn weights and becomes a base of its own. They replace the thin generic cluster bases.
 */
function addClusterBases(input: Poe1TreeInput, groups: TreeBuild, lines: LineBuilder): number {
  const candidates = Object.entries(input.mods).filter(
    ([, mod]) =>
      (mod.domain === 'affliction_jewel' || mod.domain === 'delve') &&
      (mod.generation_type === 'prefix' || mod.generation_type === 'suffix'),
  );
  let created = 0;
  for (const [id, jewel] of Object.entries(input.clusterJewels)) {
    const item = input.baseItems[id];
    const baseTags = [...(item?.tags ?? []), 'default'];
    const sizeTag = baseTags.find((tag) => tag.startsWith('expansion_jewel_'));
    const groupName = sizeTag && CLUSTER_GROUP_BY_TAG[sizeTag];
    if (!groupName) continue;

    const bases = new Map<string, BaseBuild>();
    for (const passive of jewel.passive_skills) {
      if (!passive.name || !passive.tag) continue;
      const tags = new Set([...baseTags, passive.tag]);
      const pools = new Map<string, PoolBuild>();
      for (const [internalName, mod] of candidates) {
        const weight = spawnWeight(mod.spawn_weights, tags);
        if (weight <= 0) continue;
        const pool = getOrAdd(
          pools,
          mod.domain === 'delve' ? 'Delve' : 'Base',
          () => new Map<string, LineBuild>(),
        );
        lines.addTier(pool, internalName, weight, mod.groups[0] ?? '');
      }
      if (pools.size === 0) continue;
      addNotables(pools, input.notables);
      const key = slug(`${groupName}-${passive.name}`);
      bases.set(key, {
        key,
        label: passive.name,
        rank: 0,
        signatures: new Set([`${sizeTag},${passive.tag}`]),
        baseNames: new Set([item?.name || jewel.name]),
        pools,
        cluster: {
          size: VARIANT_BY_TAG[sizeTag] ?? jewel.name,
          skill: passive.name,
          tag: passive.tag,
          statText: passive.stat_text.map(withoutMarkup),
        },
      });
      created++;
    }
    if (bases.size === 0) continue;
    groups.set(groupName, bases);

    const jewels = groups.get('Jewels');
    for (const [key, base] of jewels ?? []) {
      if ([...base.signatures].some((s) => s.split(',').includes(sizeTag))) jewels!.delete(key);
    }
  }
  return created;
}

/** The first entry whose tag the base has decides, also when it says 0. */
function spawnWeight(
  weights: readonly { tag: string; weight: number }[],
  tags: ReadonlySet<string>,
): number {
  return weights.find(({ tag }) => tags.has(tag))?.weight ?? 0;
}

function addNotables(pools: ReadonlyMap<string, PoolBuild>, notables: Notables): void {
  for (const pool of pools.values()) {
    for (const { line } of pool.values()) {
      const name = /^\d+\s+Added Passive Skill is (.+)$/.exec(line.label)?.[1];
      const notable = name === undefined ? undefined : notables[name];
      if (notable?.stats.length) line.notableStats = notable.stats;
      if (notable?.reminder.length) line.notableReminder = notable.reminder;
    }
  }
}

function addTradeIds(stats: TradeStats, groups: TreeBuild): number {
  const index = tradeStatIndex(stats);
  let matched = 0;
  for (const bases of groups.values()) {
    for (const base of bases.values()) {
      for (const pool of base.pools.values()) {
        for (const { line } of pool.values()) {
          const ids = tradeIdsFor(line.label, index);
          if (ids.length === 0) continue;
          line.tradeStatIds = ids;
          matched++;
        }
      }
    }
  }
  return matched;
}

function finishBase(base: BaseBuild): TreeBase {
  const poolNames = [...base.pools.keys()].sort(
    (a, b) => poolRank(a) - poolRank(b) || ordinalIgnoreCase(a, b),
  );
  return {
    key: base.key,
    label: base.label,
    signatures: [...base.signatures].sort(ordinal),
    // Two sorts: names that differ only in case keep their ordinal order.
    bases: [...base.baseNames].sort(ordinal).sort(ordinalIgnoreCase),
    pools: Object.fromEntries(poolNames.map((name) => [name, finishPool(base.pools.get(name)!)])),
    ...(base.cluster ? { cluster: base.cluster } : {}),
  };
}

function finishPool(pool: PoolBuild): TreeLine[] {
  return [...pool.values()]
    .map(finishLine)
    .sort((a, b) => Number(a.joinMiss) - Number(b.joinMiss) || ordinalIgnoreCase(a.label, b.label));
}

function finishLine({ line, tags, tiers }: LineBuild): TreeLine {
  const { tradeStatIds, notableStats, notableReminder, ...head } = line;
  return {
    ...head,
    tags: [...tags].sort(ordinal),
    tiers: [...tiers.values()].sort((a, b) => a.ilvl - b.ilvl || a.min - b.min || a.max - b.max),
    ...(tradeStatIds ? { tradeStatIds } : {}),
    ...(notableStats ? { notableStats } : {}),
    ...(notableReminder ? { notableReminder } : {}),
  };
}

/** Counts the lines of either game's bases, and collects the mods in them. */
export function countLines(
  bases: readonly {
    pools: Record<string, { tradeStatIds?: string[]; tiers: { internalName: string }[] }[]>;
  }[],
): {
  bases: number;
  modLines: number;
  tiers: number;
  tradeMatched: number;
  usedMods: Set<string>;
} {
  const lines = bases.flatMap(({ pools }) => Object.values(pools).flat());
  const tiers = lines.flatMap((line) => line.tiers);
  return {
    bases: bases.length,
    modLines: lines.length,
    tiers: tiers.length,
    tradeMatched: lines.filter((line) => line.tradeStatIds).length,
    usedMods: new Set(tiers.map((tier) => tier.internalName)),
  };
}
