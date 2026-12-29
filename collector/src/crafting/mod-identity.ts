/**
 * How a mod line is named. The consumer builds the same `statId` from an item, so a line picked in the
 * web app finds the mod on the item: "Suffix|BaseColdDamageResistancePct".
 */
import type { GameMods } from './game-mods.js';
import type { RepoeMod, RepoeStat } from './repoe.js';
import { statEnumName } from './stat-name.js';

/** The game shows no more stats of a mod than this. */
export const POE1_MAX_STATS = 4;
export const POE2_MAX_STATS = 8;

/**
 * The stats that the game shows. Its own mod table decides; without it, those of RePoE's first
 * `maxStats` that have a text, because the others are not shown. Values always come from RePoE.
 */
export function visibleStats(
  internalName: string,
  mod: RepoeMod,
  dump: GameMods | undefined,
  hasText: (statId: string) => boolean,
  maxStats: number,
): RepoeStat[] {
  const listed = dump?.mods.get(internalName)?.stats;
  const found = listed?.flatMap(({ id }) => mod.stats.find((stat) => stat.id === id) ?? []);
  // A patch has changed the mod since the dump was made when a stat is gone.
  if (found && found.length === listed!.length) return found;
  return mod.stats
    .slice(0, maxStats)
    .filter((stat) => !stat.id.startsWith('dummy_stat_') && hasText(stat.id));
}

/** Null for corrupted implicits and mods without stats: nothing can ask for them. */
export function statIdOf(
  mod: RepoeMod,
  stats: readonly RepoeStat[],
  dump: GameMods | undefined,
): string | null {
  const type = modTypeOf(mod);
  if ((type !== 'Prefix' && type !== 'Suffix') || stats.length === 0) return null;
  const names = stats.map((stat) => dump?.statIds.get(stat.id) ?? statEnumName(stat.id));
  return `${type}|${names.join('+')}`;
}

/** RePoE's "prefix" is the game's "Prefix". */
export const modTypeOf = (mod: RepoeMod): string =>
  mod.generation_type.charAt(0).toUpperCase() + mod.generation_type.slice(1);
