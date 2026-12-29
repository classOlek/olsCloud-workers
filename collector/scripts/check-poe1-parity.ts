/**
 * Compares our PoE1 mod tree with a reference that was built elsewhere, from the same inputs.
 *
 *   COLLECTOR_CONTACT_EMAIL=… pnpm exec tsx scripts/check-poe1-parity.ts <reference folder>
 *
 * The folder needs `repoe_mods_clean/`, the game's dump in another folder `*_mods_clean/`, and
 * `computed/mod_tree.json`. The texts
 * of heist gear, relics and maps are not in it, so those come from RePoE. With the game's dump the
 * trees must be the same byte for byte, all but `builtAt`. Without it, the differences are listed.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { buildUserAgent } from '../src/config.js';
import { parseGameMods, type GameMods } from '../src/crafting/game-mods.js';
import { buildPoe1Tree, type ModTree, type TreeLine } from '../src/crafting/poe1-tree.js';
import type { RepoeTranslation } from '../src/crafting/repoe.js';
import { POE1_SPECIAL_TRANSLATIONS, REPOE_URL } from '../src/crafting/sources.js';

interface DumpedMod {
  internalName: string;
  modType: string;
  level: number;
  displayName: string;
  stats: { enumName: string; gggId: string; min: number; max: number }[];
}

const dir = process.argv[2];
if (!dir) throw new Error('usage: check-poe1-parity.ts <reference folder>');

const read = <T>(...path: string[]): T => JSON.parse(readFileSync(join(dir, ...path), 'utf8')) as T;
const repoe = <T>(name: string): T => read<T>('repoe_mods_clean', name);

/** The game's dump in the format of `inputs/game-mods.json.gz`. */
function convertDump(): GameMods {
  const statIds: Record<string, string> = {};
  const mods: unknown[] = [];
  const dump = readdirSync(dir!).find(
    (name) => name.endsWith('_mods_clean') && name !== 'repoe_mods_clean',
  );
  if (!dump) throw new Error('no dump of the game in the reference folder');
  for (const file of readdirSync(join(dir!, dump)).sort()) {
    if (file === 'index.json') continue;
    for (const mod of read<DumpedMod[]>(dump, file)) {
      for (const stat of mod.stats) statIds[stat.gggId] = stat.enumName;
      const stats = mod.stats.map((s) => [s.gggId, s.min, s.max]);
      mods.push([mod.internalName, mod.displayName, mod.modType, mod.level, stats]);
    }
  }
  const doc = { schema: 1, game: 'poe1', builtAt: '', statIds, mods };
  return parseGameMods(gzipSync(JSON.stringify(doc)), 'poe1');
}

async function fetchTranslations(path: string): Promise<RepoeTranslation[]> {
  const response = await fetch(REPOE_URL + path, { headers: { 'user-agent': buildUserAgent() } });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return (await response.json()) as RepoeTranslation[];
}

/** Every line of the tree under a name that does not depend on its stat id. */
function linesOf(tree: ModTree): Map<string, TreeLine & { where: string }> {
  const lines = new Map<string, TreeLine & { where: string }>();
  for (const [group, { bases }] of Object.entries(tree.tree)) {
    for (const base of bases) {
      for (const [pool, poolLines] of Object.entries(base.pools)) {
        for (const line of poolLines) {
          for (const tier of line.tiers) {
            const where = `${group} | ${base.key} | ${pool}`;
            lines.set(`${where} | ${tier.internalName}`, { ...line, where });
          }
        }
      }
    }
  }
  return lines;
}

// The reference has another name for the number of the game's mods, in its `meta` at the start.
const expectedText = readFileSync(join(dir, 'computed', 'mod_tree.json'), 'utf8').replace(
  /"\w+Rows":/,
  '"gameRows":',
);
const expected = JSON.parse(expectedText) as ModTree;
const input = {
  source: REPOE_URL,
  mods: repoe<never>('mods.json'),
  modsByBase: repoe<never>('mods_by_base.json'),
  baseItems: repoe<never>('base_items.json'),
  clusterJewels: repoe<never>('cluster_jewels.json'),
  translations: repoe<never>('stat_translations.json'),
  specialTranslations: (
    await Promise.all(POE1_SPECIAL_TRANSLATIONS.map((path) => fetchTranslations(path)))
  ).flat(),
  notables: repoe<never>('notables.json'),
  tradeStats: repoe<never>('trade_stats.json'),
};

const withDump = JSON.stringify(
  buildPoe1Tree({ ...input, gameMods: convertDump() }, expected.meta.builtAt),
);
const same = withDump === expectedText;
console.log(`with the game's dump: ${same ? 'the same bytes' : 'DIFFERENT'} (${withDump.length})`);
if (!same) {
  let at = 0;
  while (withDump[at] === expectedText[at]) at++;
  console.log(`  theirs: …${expectedText.slice(at - 200, at + 200)}`);
  console.log(`  ours  : …${withDump.slice(at - 200, at + 200)}`);
  process.exitCode = 1;
}

const without = buildPoe1Tree({ ...input, gameMods: undefined }, expected.meta.builtAt);
const [theirs, ours] = [linesOf(expected), linesOf(without)];
const changed = new Map<string, string[]>();
for (const [name, line] of theirs) {
  const other = ours.get(name);
  if (other && other.statId === line.statId && other.label === line.label) continue;
  const mod = name.slice(name.lastIndexOf('|') + 2);
  if (!changed.has(mod)) {
    changed.set(mod, [
      line.where,
      `${line.statId}`,
      `${other?.statId}`,
      line.label,
      `${other?.label}`,
    ]);
  }
}
console.log(
  `without it: ${JSON.stringify({ ...without.meta, groups: undefined, source: undefined })}`,
);
console.log(`  mods with another stat id or label: ${changed.size}`);
const groups = new Map<string, number>();
for (const [where] of changed.values()) {
  const group = where!.split(' | ')[0]!;
  groups.set(group, (groups.get(group) ?? 0) + 1);
}
console.log(`  by group: ${JSON.stringify(Object.fromEntries(groups))}`);
for (const [mod, [where, a, b, la, lb]] of [...changed].slice(0, 12)) {
  console.log(
    `  ${mod} (${where})\n    theirs: ${a}\n            ${la}\n    ours  : ${b}\n            ${lb}`,
  );
}
