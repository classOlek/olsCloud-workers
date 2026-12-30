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
import type {
  PricingBase,
  PricingRule,
  RuleAction,
  RulesOutcome,
} from '../src/price-check/pricing-rules.js';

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

const NO_VALUE = 'This mod has a choice and no value. Only Ignore is possible';
const NOT_READ =
  'The text has no lines that name the modifiers, so they were not read. Copy the item with Ctrl+Alt+C';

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
 * the filters for the search. A rule is only called applied when no filter depends on the mod's value.
 */
export function applyRules(
  item: ParsedItem,
  bases: readonly PricingBase[],
  untouched: FilterPreset,
  presetOf: (item: ParsedItem) => FilterPreset,
): { stats: StatFilter[]; rules: RulesOutcome } {
  const affixes = affixesOf(item);
  const fitting = bases.filter((base) => isOf(item, base));
  const rules: RulesOutcome = {
    bases: fitting.map(({ id, name }) => ({ id, name })),
    applied: [],
    notApplied: [],
    mods: affixes.map(({ label, tradeStatIds, problem }) => ({ label, tradeStatIds, problem })),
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
  for (const { label, tradeStatIds, action } of withRules[0]?.rules ?? []) {
    const hit = affixes.filter((affix) => isFor(tradeStatIds, affix));
    if (hit.length === 0) continue;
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
  if (taken.size === 0) return { stats: untouched.stats, rules };

  const rest = item.newMods.filter((mod) => !taken.has(mod));
  const preset = presetOf({
    ...item,
    // Not `newMods`: the prefix or suffix is still in use.
    statsByType: sumStatsByModType(rest),
    // Without this, EE2 looks among the other mods for the fractured one that is not there any more.
    isFractured: rest.some(({ info }) => info.type === 'fractured'),
  });
  if (preset.stats.some(({ sources }) => sources.some(({ modifier }) => taken.has(modifier)))) {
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
    rules,
  };
}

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

/** A filter that is on and has no value, also for a mod that EE2 leaves off. */
function anyValueFilter(calc: StatCalculated, { id }: FilterPreset, item: ParsedItem): StatFilter {
  // Like EE2: except in its exact search, a fractured mod may also be a normal one on the other item.
  const type =
    id !== 'filters.preset_exact' && calc.stat.trade.ids?.['explicit'] ? 'explicit' : calc.type;
  const filter = calculatedStatToFilter({ ...calc, type }, 0, item);
  return {
    ...filter,
    disabled: false,
    ...(filter.roll ? { roll: { ...filter.roll, min: undefined, max: undefined } } : {}),
  };
}
