/** Finds the trade site's explicit stat ids for a mod line, by its text. */

/** `trade_stats.json`: the trade site's answer to `/api/trade/data/stats`. */
export interface TradeStats {
  result: { id: string; entries: { id: string; text: string }[] }[];
}

/** "[Resistances|Fire Resistance]" -> "Fire Resistance". PoE2 marks its keywords like this. */
export const withoutMarkup = (text: string): string =>
  text.replace(/\[(?:[^\]|]*\|)?([^\]]*)\]/g, '$1');

/**
 * Signs, case and spaces differ between the game's texts and the trade site's, and the game now
 * writes "Supported by Level # Fork Support" where it was "Supported by Level # Fork".
 */
export const normalizeStat = (text: string): string =>
  text
    .replace(/\+/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^(socketed gems are supported by .+) support$/, '$1');

/**
 * Only the "explicit" entries: every craftable line is an explicit mod, and the same text can exist
 * as an implicit or enchant with another id.
 */
export function tradeStatIndex(stats: TradeStats | undefined): Map<string, string> {
  const index = new Map<string, string>();
  for (const group of stats?.result ?? []) {
    if (group.id !== 'explicit') continue;
    for (const entry of group.entries) {
      const key = normalizeStat(withoutMarkup(entry.text));
      if (key !== '' && !index.has(key)) index.set(key, entry.id);
    }
  }
  return index;
}

/**
 * The site lists the halves of a hybrid line ("A / B") separately, so each may have its own id.
 * `halves` gives every wording of each half, the best first; by default, the label's own.
 */
export function tradeIdsFor(
  label: string,
  index: Map<string, string>,
  halves: readonly (readonly string[])[] = label.split(' / ').map((half) => [half]),
): string[] {
  const whole = index.get(normalizeStat(label));
  if (whole !== undefined) return [whole];
  const ids = new Set<string>();
  for (const wordings of halves) {
    const found = wordings.map(normalizeStat).find((wording) => index.has(wording));
    if (found !== undefined) ids.add(index.get(found)!);
  }
  return [...ids];
}
