/**
 * Items that every new engine must read before it is published. The texts are what the game copies with
 * Ctrl+Alt+C. The expectations are loose, so that EE2 can improve its choice of filters; one that fails
 * keeps the old engine in use until somebody has looked at it.
 */
import type { EngineAnswer, EngineSearch, NinjaEntry } from '../src/price-check/engine.js';
import {
  OTHER_MODS,
  WAYSTONE_PROPERTIES,
  type PricingBase,
  type RuleAction,
} from '../src/price-check/pricing-rules.js';

export interface Sample {
  name: string;
  text: string;
  /** The bases that the item may be of, with pricing rules. */
  bases?: PricingBase[];
  /** What is wrong with the answer, null when it is good. */
  problem(answer: EngineAnswer): string | null;
}

interface Expected {
  /** Each must be in the body of the search. */
  inQuery: string[];
  /** The text of a filter that must be there. */
  filter: string;
  enabled: boolean;
  /** The entry of poe.ninja, if the item has one there. */
  ninja?: NinjaEntry;
}

function search({ inQuery, filter, enabled, ninja }: Expected): Sample['problem'] {
  return (answer) => {
    if (!answer.ok) return answer.error;
    const { query, filters, unknownMods }: EngineSearch = answer.search;
    const body = JSON.stringify(query);
    const missing = [...inQuery, '"status":{"option":', '"sort":{"price":"asc"}'].find(
      (part) => !body.includes(part),
    );
    if (missing !== undefined) return `no ${missing} in ${body}`;
    if (unknownMods.length > 0) return `unknown: ${unknownMods.join(' | ')}`;
    const found = filters.find(({ text }) => text.trim() === filter);
    if (!found) return `no filter "${filter}" in ${filters.map(({ text }) => text).join(' | ')}`;
    if (found.enabled !== enabled) return `"${filter}" is ${enabled ? 'off' : 'on'}`;
    if (ninja && JSON.stringify(answer.ninja) !== JSON.stringify(ninja)) {
      return `the entry of poe.ninja is ${JSON.stringify(answer.ninja)}`;
    }
    return null;
  };
}

/** What the search must say about a stat: the least value, `anyValue`, or `gone` when it must not ask for it. */
type Asked = { minAtMost: number } | 'anyValue' | 'gone';

interface QueryFilter {
  id: string;
  value?: { min?: number; max?: number };
  disabled?: boolean;
}

/**
 * Only what the rules are about: that this one was applied and no other, and what the search asks for these
 * trade ids. Everything else about the search may change with EE2.
 */
function searchWithRules(applied: string, asked: Record<string, Asked>): Sample['problem'] {
  return (answer) => {
    if (!answer.ok) return answer.error;
    if (answer.rules?.applied.map(({ label }) => label).join() !== applied) {
      return `the pricing rules: ${JSON.stringify(answer.rules)}`;
    }
    const { query } = answer.search.query as { query: { stats: { filters: QueryFilter[] }[] } };
    const filters = query.stats.flatMap((group) => group.filters).filter((one) => !one.disabled);
    const wrong = Object.keys(asked).find((id) => {
      const expected = asked[id]!;
      const found = filters.find((filter) => filter.id === id);
      if (expected === 'gone' || !found) return expected !== 'gone' || found !== undefined;
      const { min, max } = found.value ?? {};
      if (expected === 'anyValue') return min !== undefined || max !== undefined;
      return min === undefined || min > expected.minAtMost;
    });
    return wrong === undefined ? null : `${wrong} in ${JSON.stringify(filters)}`;
  };
}

/** A base with one rule for each stat. */
const baseWith = (baseName: string, action: RuleAction, ...stats: string[]): PricingBase[] => [
  {
    id: 'sample',
    name: 'Sample',
    baseNames: [baseName],
    itemLevelMin: 1,
    itemLevelMax: 100,
    rules: stats.map((stat) => ({ label: stat, tradeStatIds: [`explicit.${stat}`], action })),
  },
];

/** Every rule that a waystone can have: all it says is searched for, except the revives and its modifiers. */
const WAYSTONE_BASE: PricingBase[] = [
  {
    id: 'sample',
    name: 'Sample',
    baseNames: ['Waystone (Tier 14)'],
    itemLevelMin: 1,
    itemLevelMax: 100,
    rules: [
      ...WAYSTONE_PROPERTIES.map(({ id }) => ({
        label: id,
        tradeStatIds: [id],
        action: id === 'map_filters.map_revives' ? ('ignore' as const) : ('include' as const),
      })),
      { label: OTHER_MODS.id, tradeStatIds: [OTHER_MODS.id], action: 'ignore' },
    ],
  },
];

/** The search must ask for each property with a value a little below that of the item, and leave nothing off. */
const waystoneWithRules: Sample['problem'] = (answer) => {
  if (!answer.ok) return answer.error;
  const { search, rules } = answer;
  if (rules?.applied.length !== WAYSTONE_BASE[0]!.rules.length || rules.notApplied.length > 0) {
    return `the pricing rules: ${JSON.stringify(rules)}`;
  }
  const { query } = search.query as {
    query: {
      type?: string;
      filters: { map_filters?: { filters: Record<string, { min?: number }> } };
    };
  };
  // With anything else that EE2 adds to each search, the trade site finds it too complex.
  const groups = Object.keys(query.filters).sort().join();
  if (query.type !== 'Waystone (Tier 14)' || groups !== 'map_filters,trade_filters') {
    return `not a simple search: ${JSON.stringify(query)}`;
  }
  const asked = query.filters.map_filters?.filters ?? {};
  const values = {
    map_iir: 52,
    map_packsize: 9,
    map_rare_monsters: 23,
    map_magic_monsters: 12,
    map_bonus: 95,
  };
  const wrong = Object.entries(values).find(([name, value]) => {
    const min = asked[name]?.min;
    return min === undefined || min > value || min < value * 0.8;
  });
  if (wrong !== undefined || asked['map_revives'] !== undefined) {
    return `the search asks for ${JSON.stringify(asked)}`;
  }
  const off = search.filters.filter(({ enabled }) => !enabled);
  return off.length === 0 ? null : `off: ${off.map(({ text }) => text).join(' | ')}`;
};

const WAYSTONE = `Item Class: Waystones
Rarity: Rare
Twisted Vector
Waystone (Tier 14)
--------
Monster Level: 78
Revives Available: 2 (augmented)
Item Rarity: +52% (augmented)
Pack Size: +9% (augmented)
Monster Rarity: +23% (augmented)
Monster Effectiveness: +12% (augmented)
Waystone Drop Chance: +95% (augmented)
--------
Item Level: 82
--------
{ Prefix Modifier "Tough" (Tier: 1) }
20(20-25)% more Monster Life
{ Prefix Modifier "Fleeting" (Tier: 1) }
Monsters have 10(10-15)% increased Attack, Cast and Movement Speed
{ Prefix Modifier "Profane" (Tier: 1) }
Monsters deal 17(15-19)% of Damage as Extra Chaos
{ Suffix Modifier "of the Prism" (Tier: 1) }
+31(30-34)% Monster Elemental Resistances
{ Suffix Modifier "of Erosion" (Tier: 1) }
Players are periodically Cursed with Elemental Weakness — Unscalable Value
{ Suffix Modifier "of Hexwarding" (Tier: 1) }
40(50-40)% less effect of Curses on Monsters
--------
Can be used in a Map Device, allowing you to enter a Map. Waystones can only be used once.
`;

const RING = `Item Class: Rings
Rarity: Rare
Rune Loop
Prismatic Ring
--------
Requires: Level 45
--------
Item Level: 79
--------
{ Implicit Modifier — Elemental, Fire, Cold, Lightning, Resistance }
+8(7-10)% to all Elemental Resistances
--------
{ Prefix Modifier "Vaporous" (Tier: 3) — Defences }
+143(124-151) to Evasion Rating
{ Suffix Modifier "of the Wrestler" (Tier: 7) — Attribute }
+12(9-12) to Strength
{ Suffix Modifier "of Warmth" (Tier: 3) — Mana }
8(8-12)% increased Mana Regeneration Rate
5% increased Light Radius
{ Suffix Modifier "of the Penguin" (Tier: 7) — Elemental, Cold, Resistance }
+15(11-15)% to Cold Resistance
`;

export const SAMPLES: readonly Sample[] = [
  {
    name: 'rare weapon',
    problem: search({
      inQuery: ['"option":"weapon.bow"', '"dps":{"min":'],
      filter: 'Total DPS: #',
      enabled: true,
    }),
    text: `Item Class: Bows
Rarity: Rare
Oblivion Strike
Rider Bow
--------
Physical Damage: 36-61
Elemental Damage: 27-36 (fire), 9-13 (cold), 5-82 (lightning)
Critical Hit Chance: 5.00%
Attacks per Second: 1.20
--------
Requires: Level 51, 103 (augmented) Dex
--------
Item Level: 80
--------
{ Prefix Modifier "Shocking" (Tier: 4) — Damage, Elemental, Lightning, Attack }
Adds 5(1-5) to 82(62-89) Lightning Damage
{ Prefix Modifier "Scorching" (Tier: 5) — Damage, Elemental, Fire, Attack }
Adds 27(20-30) to 36(31-46) Fire Damage
{ Prefix Modifier "Icy" (Tier: 8) — Damage, Elemental, Cold, Attack }
Adds 9(6-9) to 13(10-15) Cold Damage
{ Suffix Modifier "of Radiance" (Tier: 1) — Attack }
+57(41-60) to Accuracy Rating
15% increased Light Radius
`,
  },
  {
    name: 'rare armour',
    problem: search({
      inQuery: ['"option":"armour.chest"', '"ar":{"min":'],
      filter: 'Armour: #',
      enabled: true,
    }),
    text: `Item Class: Body Armours
Rarity: Rare
Hate Pelt
Soldier Cuirass
--------
Quality: +20% (augmented)
Armour: 3075 (augmented)
--------
Requires: Level 65, 121 (unmet) Str
--------
Sockets: S S S
--------
Item Level: 80
--------
54% increased Armour, Evasion and Energy Shield (rune)
--------
{ Prefix Modifier "Impenetrable" (Tier: 1) — Defences }
103(101-110)% increased Armour
{ Prefix Modifier "Hardened" (Tier: 1) — Defences }
+70(70-86) to Armour
41(39-42)% increased Armour
{ Prefix Modifier "Unmoving" (Tier: 2) — Defences }
+256(226-256) to Armour (desecrated)
{ Suffix Modifier "of the Titan" (Tier: 1) — Attribute }
+32(31-33) to Strength
{ Suffix Modifier "of Allaying" (Tier: 3) — Physical, Ailment }
48(50-46)% reduced Duration of Bleeding on You
{ Suffix Modifier "of the Essence" (Tier: 1) }
Hits against you have 44(40-50)% reduced Critical Damage Bonus
`,
  },
  {
    name: 'rare ring',
    problem: search({
      inQuery: ['"option":"accessory.ring"', '"pseudo.pseudo_total_elemental_resistance"'],
      filter: '#% total Elemental Resistance',
      enabled: true,
    }),
    text: RING,
  },
  {
    name: 'unique',
    problem: search({
      inQuery: ['"name":"The Eternal Spark"', '"type":"Crystal Focus"'],
      filter: '#% to Lightning Resistance',
      enabled: true,
      ninja: { ns: 'UNIQUE', name: 'The Eternal Spark', variant: 'Crystal Focus' },
    }),
    text: `Item Class: Foci
Rarity: Unique
The Eternal Spark
Crystal Focus
--------
Energy Shield: 44 (augmented)
--------
Requires: Level 26, 43 (augmented) Int
--------
Item Level: 81
--------
{ Unique Modifier — Defences }
56(50-70)% increased Energy Shield
{ Unique Modifier — Mana }
40% increased Mana Regeneration Rate while stationary
{ Unique Modifier — Elemental, Lightning, Resistance }
+26(20-30)% to Lightning Resistance
{ Unique Modifier — Elemental, Lightning, Resistance }
+5% to Maximum Lightning Resistance
{ Unique Modifier — Mana }
40% increased Mana Regeneration Rate
--------
A flash of blue, a stormcloud's kiss,
her motionless dance the pulse of bliss
`,
  },
  {
    name: 'waystone',
    problem: search({
      inQuery: ['"type":"Waystone (Tier 14)"'],
      filter: 'Waystone Drop Chance: #%',
      enabled: false,
    }),
    text: WAYSTONE,
  },
  {
    name: 'tablet',
    problem: search({
      inQuery: ['Delirium Tablet'],
      filter: '#% increased Pack Size',
      enabled: true,
      ninja: { ns: 'ITEM', name: 'Delirium Tablet', variant: 'Magic' },
    }),
    text: `Item Class: Tablet
Rarity: Magic
Breeding Delirium Tablet
--------
Item Level: 80
--------
{ Implicit Modifier }
Adds a Mirror of Delirium to a Map
10 uses remaining
--------
{ Prefix Modifier "Breeding" }
7(4-10)% increased Pack Size in Map
--------
Can be used in a personal Map Device to add modifiers to a Map.
`,
  },
  {
    name: 'jewel',
    problem: search({
      inQuery: ['"option":"jewel"'],
      filter: '#% increased Evasion Rating',
      enabled: false,
    }),
    text: `Item Class: Jewels
Rarity: Rare
Honour Curio
Emerald
--------
Item Level: 80
--------
{ Prefix Modifier "Sharpshooter's" — Damage, Attack }
14(6-16)% increased Damage with Bows
{ Prefix Modifier "Acrobatic" — Defences }
18(10-20)% increased Evasion Rating
{ Suffix Modifier "of Haste" — Speed, Attack }
3(2-4)% increased Attack Speed
--------
Place into an allocated Jewel Socket on the Passive Skill Tree. Right click to remove from the Socket.
`,
  },
  {
    // EE2 prices these on the currency exchange, not by a search.
    name: 'currency',
    problem: (answer) =>
      !answer.ok && answer.error.includes('currency exchange')
        ? null
        : 'not left to the currency exchange',
    text: `Item Class: Stackable Currency
Rarity: Currency
Exalted Orb
--------
Stack Size: 7/20
--------
Augments a Rare item with a new random modifier
--------
Right click this item then left click a rare item to apply it.
`,
  },
  {
    // The mod must also leave the total, and the rule for one stat of a hybrid must not apply.
    name: 'rule that ignores a mod',
    bases: baseWith('Prismatic Ring', 'ignore', 'stat_4220027924', 'stat_789117908'),
    problem: searchWithRules('stat_4220027924', {
      // The implicit gives 8 % to all three. With the 15 % of the mod it would ask for more.
      'pseudo.pseudo_total_elemental_resistance': { minAtMost: 24 },
      'explicit.stat_4220027924': 'gone',
    }),
    text: RING,
  },
  {
    name: 'rule for any value',
    bases: baseWith('Expedition Tablet', 'anyValue', 'stat_1352729973'),
    problem: searchWithRules('stat_1352729973', {
      'explicit.stat_4219583418': { minAtMost: 18 },
      'explicit.stat_1352729973': 'anyValue',
    }),
    text: `Item Class: Tablet
Rarity: Magic
Collector's Expedition Tablet of Exiles
--------
Item Level: 80
--------
{ Implicit Modifier }
Adds a Kalguuran Expedition to a Map
10 uses remaining
--------
{ Prefix Modifier "Collector's" }
18(10-20)% increased quantity of Expedition Artifacts dropped by Monsters in Map
{ Suffix Modifier "of Exiles" }
Map has 35(20-40)% increased chance to contain Rogue Exiles
--------
Can be used in a personal Map Device to add modifiers to a Map.
`,
  },
  {
    name: 'rules for a waystone',
    bases: WAYSTONE_BASE,
    problem: waystoneWithRules,
    text: WAYSTONE,
  },
  {
    // The total keeps the cold resistance: without it, the search would find worse rings.
    name: 'rule that includes a mod',
    bases: baseWith('Prismatic Ring', 'include', 'stat_4220027924'),
    problem: (answer) =>
      searchWithRules('stat_4220027924', {
        'pseudo.pseudo_total_elemental_resistance': { minAtMost: 39 },
        'explicit.stat_4220027924': { minAtMost: 15 },
      })(answer) ??
      search({
        inQuery: ['{"id":"pseudo.pseudo_total_elemental_resistance","value":{"min":3'],
        filter: '#% to Cold Resistance',
        enabled: true,
      })(answer),
    text: RING,
  },
];
