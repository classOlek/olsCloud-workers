/** Finds the trade site's stat ids for a mod line, by its text. */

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
 * The site lists a mod once per way in which an item can have it: what bones add is "desecrated", what essences and
 * alloys add is "crafted".
 */
export type TradeGroup = 'explicit' | 'desecrated' | 'crafted';

/**
 * Only the entries of one group: every line that can roll is an explicit mod, and the same text can exist
 * as an implicit or enchant with another id.
 */
export function tradeStatIndex(
  stats: TradeStats | undefined,
  wanted: TradeGroup = 'explicit',
): Map<string, string> {
  const index = new Map<string, string>();
  for (const group of stats?.result ?? []) {
    if (group.id !== wanted) continue;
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
  /** The values as the first wording has them, the average when it has several numbers. Null when they are not known. */
  range?: { min: number; max: number } | null;
}

/**
 * Finds the ids by the game's stats, which is exact. The same text can stand for two stats: "#%
 * increased Armour" is one id on a ring and another, "(Local)", on a body armour. The text only
 * helps with the few entries that the site numbers in another way.
 */
export function tradeIdFinder(
  stats: TradeStats | undefined,
): (parts: readonly TextPart[]) => string[] {
  const find = tradeStatFinder(stats);
  return (parts) => [...new Set(parts.flatMap((part) => find(part)?.id ?? []))];
}

/** The same for one part, with the site's text. */
export function tradeStatFinder(
  stats: TradeStats | undefined,
  group: TradeGroup = 'explicit',
): (part: TextPart) => { id: string; text: string } | undefined {
  const byText = tradeStatIndex(stats, group);
  const entries = stats?.result.find(({ id }) => id === group)?.entries ?? [];
  const known = new Map(entries.map((entry) => [entry.id, entry]));
  return ({ statIds, wordings }) => {
    const exact = known.get(`${group}.stat_${tradeStatNumber(statIds)}`);
    if (exact !== undefined) return exact;
    const wording = wordings.map(normalizeStat).find((candidate) => byText.has(candidate));
    return wording === undefined ? undefined : known.get(byText.get(wording)!);
  };
}

/** [lowest, highest] value of a search, or null for a stat that the site has no value for. */
export type TradeRange = [min: number, max: number] | null;

const TURNED = /\b(reduced|less)\b/i;

/**
 * What a part's values are in a search. Seen on PoE2's site: it compares the average of "Adds # to #", and
 * "35% reduced" is -35 where its own text says "increased". Undefined when nobody can say.
 */
export function tradeRange(part: TextPart, siteText: string): TradeRange | undefined {
  if (!siteText.includes('#')) return null;
  if (!part.range) return undefined;
  const { min, max } = part.range;
  return TURNED.test(part.wordings[0] ?? '') === TURNED.test(siteText) ? [min, max] : [-max, -min];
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
