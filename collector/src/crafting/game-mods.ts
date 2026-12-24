/**
 * The mod table a running bot read from the game: `inputs/game-mods.json.gz`, stored by the
 * dashboard. It is optional, may be older than the last patch, and comes from outside, so every
 * field is checked before it is used.
 */
import { gunzipSync } from 'node:zlib';
import type { GameId } from '@classolek/shared';
import { isGemStat } from './gem-stats.js';
import type { RepoeMods } from './repoe.js';
import { statEnumName } from './stat-name.js';

export interface GameMod {
  name: string;
  type: string;
  level: number;
  /** What the game shows of the mod's stats; it can be fewer than RePoE has. */
  stats: { id: string; min: number; max: number }[];
}

export interface GameMods {
  /** Stat id -> name in the bot's enum. */
  statIds: Map<string, string>;
  mods: Map<string, GameMod>;
}

const MAX_BYTES = 256 * 1024 * 1024;

/** Throws when anything is not as section 4 of the dashboard's `planner-data.md` says. */
export function parseGameMods(gzip: Uint8Array, game: GameId): GameMods {
  const text = gunzipSync(gzip, { maxOutputLength: MAX_BYTES }).toString('utf8');
  const doc = JSON.parse(text) as Record<string, unknown> | null;
  if (doc?.['schema'] !== 1) throw new Error('schema must be 1');
  if (doc['game'] !== game) throw new Error(`made for ${String(doc['game'])}, not for ${game}`);

  const ids = doc['statIds'];
  if (typeof ids !== 'object' || ids === null || Array.isArray(ids)) {
    throw new Error('statIds must be an object');
  }
  const statIds = new Map<string, string>();
  for (const [id, name] of Object.entries(ids)) {
    if (typeof name !== 'string' || !/^[A-Za-z_]\w*$/.test(name)) {
      throw new Error(`statIds: bad name for "${id}"`);
    }
    statIds.set(id, name);
  }

  const rows = doc['mods'];
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('mods must be a non-empty array');
  const mods = new Map<string, GameMod>();
  rows.forEach((row: unknown, i) => {
    const [internalName, mod] = parseRow(row, i);
    if (!mods.has(internalName)) mods.set(internalName, mod);
  });
  return { statIds, mods };
}

function parseRow(row: unknown, i: number): [string, GameMod] {
  if (!Array.isArray(row)) throw new Error(`mods[${i}] must be an array`);
  const [internalName, name, type, level, stats] = row as unknown[];
  if (
    typeof internalName !== 'string' ||
    internalName === '' ||
    typeof name !== 'string' ||
    typeof type !== 'string' ||
    !Number.isInteger(level) ||
    !Array.isArray(stats)
  ) {
    throw new Error(`mods[${i}] must be [internalName, displayName, modType, level, stats]`);
  }
  const parsed = stats.map((stat: unknown) => {
    const [id, min, max] = Array.isArray(stat) ? (stat as unknown[]) : [];
    if (typeof id !== 'string' || !Number.isInteger(min) || !Number.isInteger(max)) {
      throw new Error(`mods[${i}] (${internalName}): a stat must be [statId, min, max]`);
    }
    return { id, min: min as number, max: max as number };
  });
  return [internalName, { name, type, level: level as number, stats: parsed }];
}

export interface GameComparison {
  /** Mods of the pools that the dump has too. */
  checked: number;
  mismatched: number;
  examples: string[];
  /** Mods of the pools that the dump lacks, usually because a patch came after it. */
  notInDump: number;
}

const MAX_EXAMPLES = 10;

/** Compares what was built from RePoE with what the game itself says. */
export function compareWithGame(
  used: Iterable<string>,
  mods: RepoeMods,
  dump: GameMods,
): GameComparison {
  const result: GameComparison = { checked: 0, mismatched: 0, examples: [], notInDump: 0 };
  for (const internalName of used) {
    const ours = mods[internalName];
    const theirs = dump.mods.get(internalName);
    if (!ours || !theirs) {
      result.notInDump++;
      continue;
    }
    result.checked++;
    const differences: string[] = [];
    const compare = (what: string, a: string | number, b: string | number): void => {
      if (a !== b) differences.push(`${what} "${a}", in the game "${b}"`);
    };
    compare('name', ours.name, theirs.name);
    compare('level', ours.required_level, theirs.level);
    compare('type', ours.generation_type, theirs.type.toLowerCase());
    for (const stat of theirs.stats) {
      const same = ours.stats.find((s) => s.id === stat.id);
      const values = same ? `${same.min} to ${same.max}` : 'missing';
      if (!(isGemStat(stat.id) && values === '0 to 0')) {
        compare(stat.id, values, `${stat.min} to ${stat.max}`);
      }
      const enumName = dump.statIds.get(stat.id);
      if (enumName !== undefined) compare(`enum of ${stat.id}`, statEnumName(stat.id), enumName);
    }
    if (differences.length === 0) continue;
    result.mismatched++;
    if (result.examples.length < MAX_EXAMPLES) {
      result.examples.push(`${internalName}: ${differences[0]}`);
    }
  }
  return result;
}
