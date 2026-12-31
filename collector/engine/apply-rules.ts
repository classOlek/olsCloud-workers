/**
 * Applies the consumer's pricing rules between EE2's reading of an item and its search. The finished search
 * would be too late: totals such as "total Elemental Resistance" already contain the mod by then.
 */
import { type ParsedItem, type ParsedModifier, type Stat, type StatCalculated } from '@/parser';
import { ARMOUR, WEAPON } from '@/parser/meta';
import { sumStatsByModType } from '@/parser/modifiers';
import { tryParseTranslation } from '@/parser/stat-translations';
import type { FilterPreset, StatFilter } from '@/web/price-check/filters/create-presets';
import { calculatedStatToFilter } from '@/web/price-check/filters/create-stat-filters';
import { ARMOUR_STATS, WEAPON_STATS } from '@/web/price-check/filters/pseudo/item-property';
import {
  OTHER_MODS,
  WAYSTONE_PROPERTIES,
  type PricingBase,
  type PricingRule,
  type RuleAction,
  type RulesOutcome,
} from '../src/price-check/pricing-rules.js';
import { PRICE_CHECK_SETTINGS } from './ee2-config.js';

/** The kinds that a rule can be for. */
const KINDS = new Set(['explicit', 'fractured', 'desecrated', 'crafted']);

const PROBLEMS = {
  armour:
    "Part of the item's armour, evasion, energy shield, runic ward or block, which is searched for as one number",
  weapon:
    "Part of the weapon's damage, attack speed, critical hit chance or spirit, which is searched for as one number",
  unrevealed: 'Not revealed yet',
  unknown: 'Exiled Exchange 2 does not know all stats of this mod',
  kind: 'Not possible for this kind of mod',
  filter: 'The trade site has no filter for this mod',
} as const;

const NO_VALUE = 'This mod has a choice and no value, so Any value is not possible';
const NOT_READ =
  'The text has no lines that name the modifiers, so they were not read. Copy the item with Ctrl+Alt+C';

const NOT_A_MOD = 'Only Ignore and Include are possible for it';
const ONLY_IGNORE = 'Only Ignore is possible for it';
const NOT_FOUND = 'Exiled Exchange 2 did not read it from the item';

/** EE2's search without totals. */
const EXACT = 'filters.preset_exact';

/** What EE2 calls the trade site's filters for a waystone. */
const PROPERTY_FILTERS: Record<(typeof WAYSTONE_PROPERTIES)[number]['id'], string> = {
  'map_filters.map_iir': 'item.map_item_rarity',
  'map_filters.map_packsize': 'item.map_pack_size',
  'map_filters.map_rare_monsters': 'item.map_rare_monsters',
  'map_filters.map_magic_monsters': 'item.map_magic_monsters',
  'map_filters.map_bonus': 'item.map_drop_chance',
  'map_filters.map_revives': 'item.map_revives',
};

interface Affix {
  mod: ParsedModifier;
  label: string;
  tradeStatIds: string[];
  problem: string | null;
  /** The ids that each stat has for any kind of mod, without the kind. Empty for one that nobody knows. */
  stats: string[][];
}

/**
 * `untouched` is what EE2 makes of the item, and `presetOf` makes the same of a changed one. The answer has
 * the filters for the search. A rule is only called applied when the search does what it says.
 */
export function applyRules(
  item: ParsedItem,
  bases: readonly PricingBase[],
  untouched: FilterPreset,
  presetOf: (item: ParsedItem) => FilterPreset,
): { stats: StatFilter[]; rules: RulesOutcome } {
  const affixes = affixesOf(item);
  const properties = propertiesOf(item);
  const isWaystone = item.category === 'Map';
  const fitting = bases.filter((base) => isOf(item, base));
  const rules: RulesOutcome = {
    bases: fitting.map(({ id, name }) => ({ id, name })),
    applied: [],
    notApplied: [],
    mods: [
      ...properties.map(({ id, label }) => ({ label, tradeStatIds: [id], problem: null })),
      ...affixes.map(({ label, tradeStatIds, problem }) => ({ label, tradeStatIds, problem })),
      ...(isWaystone && affixes.length > 0
        ? [{ label: OTHER_MODS.label, tradeStatIds: [OTHER_MODS.id], problem: null }]
        : []),
    ],
  };

  const withRules = fitting.filter((base) => base.rules.length > 0);
  if (withRules.length > 1) {
    const names = withRules.map(({ name }) => `"${name}"`).join(' and ');
    const reason = `The item is of several bases with pricing rules: ${names}`;
    rules.notApplied = withRules.flatMap((base) =>
      base.rules.map(({ label }) => ({ label, reason })),
    );
    return { stats: untouched.stats, rules };
  }

  if (affixes.length === 0 && hasUnreadMods(item)) {
    rules.notApplied = withRules.flatMap((base) =>
      base.rules.map(({ label }) => ({ label, reason: NOT_READ })),
    );
    return { stats: untouched.stats, rules };
  }

  const taken = new Map<ParsedModifier, RuleAction>();
  const ofProperties = new Map<string, RuleAction>();
  /** Those that a rule is for, also one that could not be applied. */
  const named = new Set<Affix>();
  let others: PricingRule | undefined;
  for (const rule of withRules[0]?.rules ?? []) {
    const { label, tradeStatIds, action } = rule;
    if (tradeStatIds.includes(OTHER_MODS.id)) {
      if (isWaystone) others = rule;
      continue;
    }
    if (tradeStatIds.some((id) => id.startsWith('map_filters.'))) {
      const property = properties.find(({ id }) => tradeStatIds.includes(id));
      if (!property) continue;
      const filter = PROPERTY_FILTERS[property.id];
      if (action === 'anyValue') rules.notApplied.push({ label, reason: NOT_A_MOD });
      else if (!untouched.stats.some(({ tradeId }) => tradeId[0] === filter)) {
        rules.notApplied.push({ label, reason: NOT_FOUND });
      } else {
        ofProperties.set(filter, action);
        rules.applied.push({ label, action });
      }
      continue;
    }
    const hit = affixes.filter((affix) => isFor(tradeStatIds, affix));
    if (hit.length === 0) continue;
    hit.forEach((affix) => named.add(affix));
    const problem = hit.find((affix) => affix.problem !== null)?.problem;
    if (problem) rules.notApplied.push({ label, reason: problem });
    // The choice is a part of the trade id, so the search would still ask for this one.
    else if (action === 'anyValue' && hit.some(({ mod }) => hasChoice(mod))) {
      rules.notApplied.push({ label, reason: NO_VALUE });
    } else if (hit.some(({ mod }) => taken.has(mod))) {
      rules.notApplied.push({ label, reason: 'Another rule is for the same mod' });
    } else {
      for (const { mod } of hit) taken.set(mod, action);
      rules.applied.push({ label, action });
    }
  }
  const rest = affixes.filter((affix) => !named.has(affix));
  if (others !== undefined && rest.length > 0) {
    const { label, action } = others;
    // One that was not read could be anything. That the trade site has no filter for it does not matter here.
    const unread = rest.find(
      ({ problem }) => problem === PROBLEMS.unrevealed || problem === PROBLEMS.unknown,
    );
    if (action !== 'ignore') rules.notApplied.push({ label, reason: ONLY_IGNORE });
    else if (unread) {
      rules.notApplied.push({ label, reason: `${unread.label}: ${unread.problem}` });
    } else {
      for (const { mod } of rest) taken.set(mod, action);
      rules.applied.push({ label, action });
    }
  }

  const { stats, preset } = withoutTaken(item, taken, untouched, presetOf);
  const included = new Set(item.newMods.filter((mod) => taken.get(mod) === 'include'));
  const left = item.newMods.filter((mod) => !isTakenOut(taken.get(mod)));
  return {
    stats: withIncluded(stats, included, left, preset, item)
      .filter(({ tradeId }) => ofProperties.get(tradeId[0]!) !== 'ignore')
      .map((filter) =>
        ofProperties.get(filter.tradeId[0]!) === 'include'
          ? { ...filter, disabled: false }
          : filter,
      ),
    rules,
  };
}

const isTakenOut = (action: RuleAction | undefined): boolean =>
  action === 'ignore' || action === 'anyValue';

/** The filters without the mods that are ignored, and with those of any value on their own. */
function withoutTaken(
  item: ParsedItem,
  taken: ReadonlyMap<ParsedModifier, RuleAction>,
  untouched: FilterPreset,
  presetOf: (item: ParsedItem) => FilterPreset,
): { stats: StatFilter[]; preset: FilterPreset } {
  const rest = item.newMods.filter((mod) => !isTakenOut(taken.get(mod)));
  if (rest.length === item.newMods.length) return { stats: untouched.stats, preset: untouched };
  const preset = presetOf({
    ...item,
    // Not `newMods`: the prefix or suffix is still in use.
    statsByType: sumStatsByModType(rest),
    // Without this, EE2 looks among the other mods for the fractured one that is not there any more.
    isFractured: rest.some(({ info }) => info.type === 'fractured'),
  });
  if (
    preset.stats.some(({ sources }) =>
      sources.some(({ modifier }) => isTakenOut(taken.get(modifier))),
    )
  ) {
    throw new Error('EE2 still searches for a mod that was taken out');
  }
  const anyValue = item.newMods.filter((mod) => taken.get(mod) === 'anyValue');
  return {
    stats: [
      ...preset.stats.filter((filter) => !isEmptyModifierFilter(filter)),
      // Its count also depends on mods that allow more or fewer modifiers, which may have been taken out.
      ...untouched.stats.filter(isEmptyModifierFilter),
      ...sumStatsByModType(anyValue).map((stat) => anyValueFilter(stat, preset, item)),
    ],
    preset,
  };
}

/**
 * The filters with a value for each stat of the included mods. It only adds to what EE2 searches for: a total
 * that contains the mod stays, or the search would find items that are worse.
 *
 * @param left The mods that are not taken out. Others with the same stat add to its value, as on the trade site.
 */
function withIncluded(
  stats: StatFilter[],
  included: ReadonlySet<ParsedModifier>,
  left: readonly ParsedModifier[],
  { id }: FilterPreset,
  item: ParsedItem,
): StatFilter[] {
  let all = stats;
  for (const calc of sumStatsByModType(left)) {
    if (!calc.sources.some(({ modifier }) => included.has(modifier))) continue;
    const mods = new Set(calc.sources.map(({ modifier }) => modifier));
    const own = all.filter(
      ({ statRef, sources }) =>
        statRef === calc.stat.ref && sources.some(({ modifier }) => mods.has(modifier)),
    );
    // In its exact search EE2 has made it already, with a range of its own. The other one has totals.
    const filter =
      (id === EXACT ? own[0] : undefined) ??
      calculatedStatToFilter(
        { ...calc, type: typeFor(calc, id) },
        PRICE_CHECK_SETTINGS.searchStatRange,
        item,
      );
    all = [...all.filter((one) => !own.includes(one)), { ...filter, disabled: false }];
  }
  // A total that is off, and has nothing in it that is not searched for by now.
  return all.filter(
    ({ disabled, tag, sources }) =>
      !disabled ||
      tag !== 'pseudo' ||
      sources.length === 0 ||
      !sources.every(({ modifier }) => included.has(modifier)),
  );
}

/** The properties that the text of a waystone has. EE2 passes over one that it does not know. */
const propertiesOf = ({ category, rawText }: ParsedItem) =>
  category === 'Map'
    ? WAYSTONE_PROPERTIES.filter(({ line }) => new RegExp(`^${line}: \\+?[1-9]`, 'm').test(rawText))
    : [];

const isOf = (item: ParsedItem, base: PricingBase): boolean =>
  item.rarity !== 'Unique' &&
  item.itemLevel !== undefined &&
  item.itemLevel >= base.itemLevelMin &&
  item.itemLevel <= base.itemLevelMax &&
  base.baseNames.includes(item.info.refName);

const affixesOf = (item: ParsedItem): Affix[] =>
  item.newMods
    .filter(({ info }) => info.generation === 'prefix' || info.generation === 'suffix')
    .map((mod) => {
      const unknown = unknownLinesOf(mod, item);
      const label = [...mod.stats.map(({ translation }) => translation.string), ...unknown].join(
        ' / ',
      );
      const ids = mod.stats.map(({ stat }) => idsOf(stat, mod.info.type));
      const problem = problemOf(mod, item, unknown);
      return {
        mod,
        label:
          label ||
          `${mod.info.type === 'veiled' ? 'Unrevealed' : 'Unknown'} ${mod.info.generation}`,
        tradeStatIds: problem === null ? [...new Set(ids.flat())] : [],
        problem,
        stats: [
          ...mod.stats.map(({ stat }) => bareIdsOf(stat, mod.info.type)),
          // EE2 also calls a stat unknown that the trade site lacks for this kind of mod only.
          ...unknown.map((string) => {
            const read = tryParseTranslation({ string, unscalable: false }, 'explicit', {
              itemCategory: item.category,
              itemRarity: item.rarity,
              refName: item.info.refName,
            });
            return read ? bareIdsOf(read.stat, 'explicit') : [];
          }),
        ],
      };
    });

const idsOf = (stat: Stat, type: string): string[] => stat.trade.ids?.[type] ?? [];

function problemOf(mod: ParsedModifier, item: ParsedItem, unknown: string[]): string | null {
  if (mod.info.type === 'veiled') return PROBLEMS.unrevealed;
  if (unknown.length > 0 || mod.stats.length === 0) return PROBLEMS.unknown;
  if (!KINDS.has(mod.info.type)) return PROBLEMS.kind;
  if (mod.stats.some(({ stat }) => idsOf(stat, mod.info.type).length === 0)) return PROBLEMS.filter;
  // One stat is enough: a hybrid whose other stat alone is left out would be neither ignored nor searched for.
  const feeds = (stats: Set<string>) => mod.stats.some(({ stat }) => stats.has(stat.ref));
  if (ARMOUR.has(item.category) && feeds(ARMOUR_STATS)) return PROBLEMS.armour;
  if (WEAPON.has(item.category) && feeds(WEAPON_STATS)) return PROBLEMS.weapon;
  return null;
}

/**
 * The lines of this mod that EE2 did not understand. EE2 keeps them for the whole item only, and without
 * them a hybrid would look like the plain mod of its other stat.
 */
function unknownLinesOf({ info }: ParsedModifier, { rawText, unknownModifiers }: ParsedItem) {
  if (unknownModifiers.length === 0) return [];
  const lines = rawText.split(/\r?\n/);
  return unknownModifiers
    .filter(({ type }) => type === info.type)
    .map(({ text }) => text)
    .filter((text) =>
      lines.some((line, at) => {
        if (!line.startsWith(text)) return false;
        const header = lines
          .slice(0, at)
          .filter((before) => before.startsWith('{'))
          .at(-1);
        return info.name === undefined || header?.includes(`"${info.name}"`) === true;
      }),
    );
}

const hasChoice = ({ stats }: ParsedModifier): boolean =>
  stats.some(({ stat }) => stat.trade.option === true);

/**
 * Whether the item was copied without the lines in braces. EE2 reads only what follows such a line, so then
 * it does not even say that it left something out. An item that has lost all of its mods has no such line
 * either, but nothing below its item level that is one.
 */
function hasUnreadMods({ rarity, isUnidentified, category, info, rawText }: ParsedItem): boolean {
  if (isUnidentified || (rarity !== 'Magic' && rarity !== 'Rare')) return false;
  const lines = rawText.split(/\r?\n/);
  if (lines.some((line) => line.startsWith('{'))) return false;
  const below = lines
    .slice(lines.findIndex((line) => line.startsWith('Item Level: ')) + 1)
    .filter((line) => !/ \((implicit|enchant|rune)\)$/.test(line))
    .map((line) => line.replace(/ \((fractured|desecrated|crafted)\)$/, ''));
  // Some mods take two lines.
  return below.some((line, at) =>
    [line, `${line}\n${below[at + 1] ?? ''}`].some((string) => {
      const read = tryParseTranslation({ string, unscalable: false }, 'explicit', {
        itemCategory: category,
        itemRarity: rarity,
        refName: info.refName,
      });
      return read !== undefined && bareIdsOf(read.stat, 'explicit').length > 0;
    }),
  );
}

/** "stat_1" of "explicit.stat_1" and of "fractured.stat_1|2". */
const bare = (id: string): string => id.slice(id.indexOf('.') + 1).split('|')[0]!;

const bareIdsOf = (stat: Stat, type: string): string[] =>
  [...KINDS, type].flatMap((kind) => idsOf(stat, kind)).map(bare);

/**
 * Whether a rule with these ids is for the mod: both have the same stats. A stat can have several ids, and
 * one of them is enough. When a stat of the mod is not known, the others decide, so that a rule that may be
 * for it is reported and not forgotten.
 */
function isFor(ruleIds: PricingRule['tradeStatIds'], { stats }: Affix): boolean {
  const wanted = new Set(ruleIds.map(bare));
  const known = stats.filter((ids) => ids.length > 0);
  if (known.length === 0 || !known.every((ids) => ids.some((id) => wanted.has(id)))) return false;
  if (known.length < stats.length) return true;
  const own = new Set(known.flat());
  return [...wanted].every((id) => own.has(id));
}

const isEmptyModifierFilter = ({ tradeId }: StatFilter): boolean =>
  tradeId[0] === 'item.has_empty_modifier';

/** Like EE2: except in its exact search, a fractured mod may also be a normal one on the other item. */
const typeFor = ({ stat, type }: StatCalculated, presetId: string): string =>
  presetId !== EXACT && stat.trade.ids?.['explicit'] ? 'explicit' : type;

/** A filter that is on and has no value, also for a mod that EE2 leaves off. */
function anyValueFilter(calc: StatCalculated, { id }: FilterPreset, item: ParsedItem): StatFilter {
  const filter = calculatedStatToFilter({ ...calc, type: typeFor(calc, id) }, 0, item);
  return {
    ...filter,
    disabled: false,
    ...(filter.roll ? { roll: { ...filter.roll, min: undefined, max: undefined } } : {}),
  };
}
