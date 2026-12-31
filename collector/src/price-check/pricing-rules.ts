/**
 * Rules of the consumer that say how a price check treats certain mods of an item. They come with a check
 * as the bases that the item may be of, the engine applies them (`collector/engine/apply-rules.ts`), and
 * the result says what became of them. A rule that silently does nothing would give a wrong price, so
 * whatever cannot be read makes the check fail.
 */

/**
 * `ignore`: as if the item did not have the mod. `anyValue`: the mod has to be there, with any value.
 * `include`: it is searched for with its value, also when the engine would leave it off.
 */
export type RuleAction = 'ignore' | 'anyValue' | 'include';

/** What a waystone says about itself, by the trade site's filter for it. A rule has one of these alone. */
export const WAYSTONE_PROPERTIES = [
  { id: 'map_filters.map_iir', label: 'Item rarity', line: 'Item Rarity' },
  { id: 'map_filters.map_packsize', label: 'Pack size', line: 'Pack Size' },
  { id: 'map_filters.map_rare_monsters', label: 'Monster rarity', line: 'Monster Rarity' },
  {
    id: 'map_filters.map_magic_monsters',
    label: 'Monster effectiveness',
    line: 'Monster Effectiveness',
  },
  { id: 'map_filters.map_bonus', label: 'Waystone drop chance', line: 'Waystone Drop Chance' },
  { id: 'map_filters.map_revives', label: 'Revives available', line: 'Revives Available' },
] as const;

/** Stands for all prefixes and suffixes of a waystone without a rule of their own. They can only be ignored. */
export const OTHER_MODS = { id: 'mods.other', label: 'All other prefixes and suffixes' } as const;

export interface PricingRule {
  label: string;
  /**
   * All stats of the mod, such as "explicit.stat_1352729973". The part before the dot does not count.
   * Or one id of `WAYSTONE_PROPERTIES` or `OTHER_MODS`.
   */
  tradeStatIds: string[];
  action: RuleAction;
}

/** A base that the item may be of: which one it is shows only when the engine has read the item. */
export interface PricingBase {
  id: string;
  name: string;
  baseNames: string[];
  itemLevelMin: number;
  itemLevelMax: number;
  rules: PricingRule[];
}

export interface RulesOutcome {
  /** Those the item is of. */
  bases: { id: string; name: string }[];
  /** One entry for each rule, however often its mod is there. */
  applied: { label: string; action: RuleAction }[];
  /** Only rules that would have had something to do. */
  notApplied: { label: string; reason: string }[];
  /** What a rule can be for: the prefixes and suffixes of the item, and what a waystone says about itself. */
  mods: {
    label: string;
    tradeStatIds: string[];
    /** Why no rule is possible for it. */
    problem: string | null;
  }[];
}

const MAX_BASES = 20;
const MAX_RULES = 50;
const MAX_STATS = 10;
const MAX_NAMES = 200;
const MAX_NAME_LENGTH = 200;
const MAX_LABEL_LENGTH = 400;

export const hasRules = (bases: readonly PricingBase[] | undefined): boolean =>
  bases !== undefined && bases.some(({ rules }) => rules.length > 0);

/** The bases of a queued check, or `unusable` when a rule would get lost. */
export function readBases(value: unknown): PricingBase[] | 'unusable' {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return 'unusable';
  const bases: PricingBase[] = [];
  for (const entry of value) {
    const base = bases.length < MAX_BASES ? readBase(entry) : undefined;
    if (base) bases.push(base);
    else if (!isWithoutRules(entry)) return 'unusable';
  }
  return bases;
}

function readBase(value: unknown): PricingBase | undefined {
  const { id, name, baseNames, itemLevelMin, itemLevelMax, rules } = asObject(value);
  // The id gets into the metadata of the result.
  if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || typeof name !== 'string') return;
  if (!Number.isFinite(itemLevelMin) || !Number.isFinite(itemLevelMax)) return;
  if (!isTexts(baseNames, MAX_NAMES)) return;
  if (!Array.isArray(rules) || rules.length > MAX_RULES || !rules.every(isRule)) return;
  return {
    id,
    name: name.slice(0, MAX_NAME_LENGTH),
    baseNames,
    itemLevelMin: itemLevelMin as number,
    itemLevelMax: itemLevelMax as number,
    rules: rules.map(({ label, tradeStatIds, action }) => ({
      label: label.slice(0, MAX_LABEL_LENGTH),
      tradeStatIds,
      action,
    })),
  };
}

const isWithoutRules = (value: unknown): boolean => {
  const { rules } = asObject(value);
  return Array.isArray(rules) && rules.length === 0;
};

function isRule(value: unknown): value is PricingRule {
  const { label, tradeStatIds, action } = asObject(value);
  return (
    typeof label === 'string' &&
    isAction(action) &&
    isTexts(tradeStatIds, MAX_STATS) &&
    tradeStatIds.length > 0 &&
    tradeStatIds.every((id) => /^[^.]+\../.test(id))
  );
}

/**
 * What the engine says became of the rules, null when that is not usable. The engine runs code of somebody
 * else, so only bases that it was given are taken.
 */
export function readOutcome(value: unknown, sent: readonly PricingBase[]): RulesOutcome | null {
  const { bases, applied, notApplied, mods } = asObject(value);
  const found = listOf(bases, (entry) => {
    const base = sent.find(({ id }) => id === entry['id']);
    return base && { id: base.id, name: base.name };
  });
  const done = listOf(applied, ({ label, action }) =>
    typeof label === 'string' && isAction(action) ? { label, action } : undefined,
  );
  const notDone = listOf(notApplied, ({ label, reason }) =>
    typeof label === 'string' && typeof reason === 'string' ? { label, reason } : undefined,
  );
  const known = listOf(mods, ({ label, tradeStatIds, problem }) =>
    typeof label === 'string' &&
    isTexts(tradeStatIds, Infinity) &&
    (problem === null || typeof problem === 'string')
      ? { label, tradeStatIds, problem }
      : undefined,
  );
  if (!found || !done || !notDone || !known) return null;
  return { bases: found, applied: done, notApplied: notDone, mods: known };
}

/** Undefined when it is no list, or one entry of it is not usable. */
function listOf<T>(
  value: unknown,
  read: (entry: Record<string, unknown>) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = value.map((entry) => read(asObject(entry)));
  return entries.every((entry) => entry !== undefined) ? entries : undefined;
}

const isAction = (value: unknown): value is RuleAction =>
  value === 'ignore' || value === 'anyValue' || value === 'include';

const isTexts = (value: unknown, most: number): value is string[] =>
  Array.isArray(value) &&
  value.length <= most &&
  value.every((entry) => typeof entry === 'string' && entry.length <= MAX_NAME_LENGTH);

const asObject = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
