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

/** The site lists the halves of a hybrid line ("A / B") separately, so each may have its own id. */
export function tradeIdsFor(label: string, index: Map<string, string>): string[] {
  const whole = index.get(normalizeStat(label));
  if (whole !== undefined) return [whole];
  const ids = new Set<string>();
  for (const half of label.split(' / ')) {
    const id = index.get(normalizeStat(half));
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
}

/** One translation entry of a mod: the stats it covers and all its wordings, the best first. */
export interface TextPart {
  statIds: readonly string[];
  wordings: readonly string[];
}

/**
 * Finds the ids by the game's stats, which is exact. The same text can stand for two stats: "#%
 * increased Armour" is one id on a ring and another, "(Local)", on a body armour. The text only
 * helps with the few entries that the site numbers in another way.
 */
export function tradeIdFinder(
  stats: TradeStats | undefined,
): (parts: readonly TextPart[]) => string[] {
  const byText = tradeStatIndex(stats);
  const explicit = stats?.result.find(({ id }) => id === 'explicit')?.entries ?? [];
  const known = new Set(explicit.map(({ id }) => id));
  const find = ({ statIds, wordings }: TextPart): string | undefined => {
    const exact = `explicit.stat_${tradeStatNumber(statIds)}`;
    if (known.has(exact)) return exact;
    const wording = wordings.map(normalizeStat).find((candidate) => byText.has(candidate));
    return wording === undefined ? undefined : byText.get(wording);
  };
  return (parts) => [...new Set(parts.map(find).filter((id) => id !== undefined))];
}

/**
 * The number in "explicit.stat_3299347043": a hash of the hashes of the stat ids that share a text.
 * Checked against RePoE's PoE1 file, which lists the site's ids: 6,898 of 7,021 entries agree.
 */
export function tradeStatNumber(statIds: readonly string[]): number {
  const hashes = Buffer.alloc(statIds.length * 4);
  statIds.forEach((id, i) => hashes.writeUInt32LE(murmur2(Buffer.from(id), 0xc58f1a7b), i * 4));
  return murmur2(hashes, 0x02312233);
}

function murmur2(data: Buffer, seed: number): number {
  const M = 0x5bd1e995;
  let hash = seed ^ data.length;
  let at = 0;
  for (; data.length - at >= 4; at += 4) {
    let word = Math.imul(data.readInt32LE(at), M);
    word = Math.imul(word ^ (word >>> 24), M);
    hash = Math.imul(hash, M) ^ word;
  }
  if (at < data.length) {
    hash = Math.imul(hash ^ data.readUIntLE(at, data.length - at), M);
  }
  hash = Math.imul(hash ^ (hash >>> 13), M);
  return (hash ^ (hash >>> 15)) >>> 0;
}
