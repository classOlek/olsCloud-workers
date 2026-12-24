/**
 * Mods that grant a skill or support socketed gems. RePoE no longer translates their stats and gives
 * them the value 0; the level and the gem's name are only in the text of the mod:
 * "Socketed Gems are Supported by Level 18 [SupportFork::18|Fork Support]".
 */
import type { RepoeMod, RepoeMods, RepoeTranslation } from './repoe.js';

const TEXT = /^(.*\bLevel )(\d+)( \[[^|\]]+::\d+\|[^\]]+\].*)$/m;

/** RePoE gives such a stat the value 0, whatever the game says. */
export const isGemStat = (statId: string): boolean =>
  /^local_display_(grants|socketed_gems)_/.test(statId);

/** The mods with the level as the stat's value, and the texts that are missing for them. */
export function restoreGemStats(
  mods: RepoeMods,
  isTranslated: (statId: string) => boolean,
): { mods: RepoeMods; texts: RepoeTranslation[] } {
  const texts = new Map<string, RepoeTranslation>();
  const restore = (mod: RepoeMod): RepoeMod => {
    const [stat, second] = mod.stats.filter(({ id }) => isGemStat(id) && !isTranslated(id));
    const [, before, level, after] = TEXT.exec(mod.text ?? '') ?? [];
    // With two such stats nothing says which of them a line belongs to.
    if (!stat || second || level === undefined) return mod;
    if (!texts.has(stat.id)) {
      const condition = [{ min: null, max: null, negated: null }];
      const form = {
        condition,
        format: ['#'],
        index_handlers: [[]],
        string: `${before}{0}${after}`,
      };
      texts.set(stat.id, { ids: [stat.id], English: [form] });
    }
    const restored = { ...stat, min: Number(level), max: Number(level) };
    return { ...mod, stats: mod.stats.map((other) => (other === stat ? restored : other)) };
  };
  const restored = Object.entries(mods).map(([name, mod]) => [name, restore(mod)] as const);
  return { mods: Object.fromEntries(restored), texts: [...texts.values()] };
}
