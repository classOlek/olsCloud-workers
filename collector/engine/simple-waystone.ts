import type { ParsedItem } from '@/parser';

interface TradeBody {
  query: { type?: unknown; filters: Record<string, { filters: Record<string, unknown> }> };
}

/** What EE2 says about every item and no waystone is. */
const NEVER_A_WAYSTONE = ['mirrored', 'sanctified', 'fractured_item'];

/**
 * The same search for a waystone in fewer filters. The trade site allows only so much without a login, and
 * EE2's search with all properties of a waystone is over it ("Query is too complex").
 *
 * The name of the base says the category, the tier and that it is not unique. Whatever EE2 sends in another way
 * than expected stays as it is.
 */
export function simpleWaystone(
  body: Record<string, unknown>,
  { category, info }: ParsedItem,
): Record<string, unknown> {
  const tier = Number(/^Waystone \(Tier (\d+)\)$/.exec(info.refName)?.[1]);
  const { type, filters } = (body as unknown as TradeBody).query;
  const range = filters['map_filters']?.filters['map_tier'] as { min?: number; max?: number };
  const isPlain =
    category === 'Map' &&
    type === undefined &&
    filters['type_filters']?.filters['category'] !== undefined &&
    range?.min === tier &&
    range.max === tier;
  if (!isPlain) return body;

  const isNeedless = (name: string, value: unknown): boolean => {
    const { option } = value as { option?: unknown };
    return (
      name === 'map_tier' ||
      name === 'category' ||
      (name === 'rarity' && option === 'nonunique') ||
      (NEVER_A_WAYSTONE.includes(name) && option === 'false')
    );
  };
  const left = Object.entries(filters)
    .map(([group, one]) => {
      const kept = Object.entries(one.filters).filter((entry) => !isNeedless(...entry));
      return [group, { ...one, filters: Object.fromEntries(kept) }] as const;
    })
    .filter(([, one]) => Object.keys(one.filters).length > 0);
  const query = { ...(body['query'] as object), type: info.refName };
  return { ...body, query: { ...query, filters: Object.fromEntries(left) } };
}
