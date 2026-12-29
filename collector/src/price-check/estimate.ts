/**
 * What Exiled Exchange 2 (EE2) shows beside its search: poe.ninja's price of an item by its name,
 * whatever its modifiers are. EE2 says which entry it is, and we look it up in the published economy.
 * It has no part in the price, which is what the listings say.
 */
import type { EconomySnapshotFile } from '@classolek/shared';
import type { NinjaEntry } from './engine.js';
import { wholePrice, type Amount, type Rates } from './price.js';

/** The part of poe.ninja's answers that we read. Nobody promises their shape. */
interface Overview {
  core?: { primary?: unknown };
  items?: { id?: unknown; name?: unknown }[];
  lines?: Line[];
}
interface Line {
  /** In `exchange`, of one of `items`. */
  id?: unknown;
  /** In `stashItem`, with the next two. Only tablets have a variant, their rarity. */
  name?: unknown;
  baseType?: unknown;
  variant?: unknown;
  primaryValue?: unknown;
}

/** Of one, also when the item is a stack. Null when poe.ninja does not have it, as with any rare gear. */
export function estimateOf(
  entry: NinjaEntry | null,
  file: EconomySnapshotFile | null,
  rates: Rates,
): Amount | null {
  if (!entry || !file) return null;
  try {
    const found = find(entry, file);
    if (!found) return null;
    const { value, currency } = found;
    const rate = rates.get(currency);
    return rate === undefined ? { amount: value, currency } : wholePrice(value * rate, rates);
  } catch {
    // It is only an extra, so a file with another shape must not cost the price.
    return null;
  }
}

function find(
  { ns, name, variant }: NinjaEntry,
  { categories }: EconomySnapshotFile,
): { value: number; currency: string } | undefined {
  const priceIn = (overview: Overview, line: Line | undefined) => {
    const value = line?.primaryValue;
    const currency = overview.core?.primary;
    return typeof value === 'number' && value > 0 && typeof currency === 'string'
      ? { value, currency }
      : undefined;
  };
  for (const [type, body] of Object.entries(categories.stashItem ?? {})) {
    if (type.startsWith('Unique') !== (ns === 'UNIQUE')) continue;
    const overview = body as Overview;
    const line = overview.lines?.find(
      (one) => one.name === name && isVariant(one, ns === 'UNIQUE', variant),
    );
    const price = priceIn(overview, line);
    if (price) return price;
  }
  if (ns === 'UNIQUE' || variant !== null) return undefined;
  for (const body of Object.values(categories.exchange ?? {})) {
    const overview = body as Overview;
    const item = overview.items?.find((one) => one.name === name);
    const price = priceIn(overview, item && overview.lines?.find((line) => line.id === item.id));
    if (price) return price;
  }
  return undefined;
}

/** For a unique, EE2's variant is the base, but only "Relic" for a relic and nothing for a flask. */
function isVariant(line: Line, unique: boolean, variant: string | null): boolean {
  if (!unique) return (line.variant ?? null) === variant;
  if (variant === 'Relic') return String(line.baseType).endsWith(' Relic');
  return variant === null || line.baseType === variant;
}
