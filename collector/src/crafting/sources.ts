/** Where the public files come from: RePoE's export of the game files, and GGG's passive tree. */
import type { GameId } from '@classolek/shared';
import type { Poe2TranslationFile } from './poe2-catalog.js';
import { isSameFile, type Web } from './web.js';

export const REPOE_URL = 'https://repoe-fork.github.io/';

/** Below it are a game's files and its art. */
export const repoeUrl = (game: GameId): string => REPOE_URL + (game === 'poe2' ? 'poe2/' : '');

/** Name used here -> file below `repoeUrl(game)`, or a URL of its own. */
type SourceFiles = Record<string, string>;

/** Texts that PoE1's main translation file lacks. The first file that knows a stat wins. */
export const POE1_SPECIAL_TRANSLATIONS = [
  'stat_translations/heist_equipment.json',
  'stat_translations/sanctum_relic.json',
  'stat_translations/atlas.json',
  'stat_translations/leaguestone.json',
] as const;

export const POE1_SOURCES = {
  mods: 'mods.json',
  modsByBase: 'mods_by_base.json',
  baseItems: 'base_items.json',
  uniques: 'uniques.json',
  clusterJewels: 'cluster_jewels.json',
  fossils: 'fossils.json',
  translations: 'stat_translations.json',
  heistTexts: POE1_SPECIAL_TRANSLATIONS[0],
  relicTexts: POE1_SPECIAL_TRANSLATIONS[1],
  atlasTexts: POE1_SPECIAL_TRANSLATIONS[2],
  leaguestoneTexts: POE1_SPECIAL_TRANSLATIONS[3],
  passiveTree: 'https://raw.githubusercontent.com/grindinggear/skilltree-export/master/data.json',
} as const satisfies SourceFiles;

const poe2Texts = <T extends string>(name: T): `stat_translations/${T}_descriptions.json` =>
  `stat_translations/${name}_descriptions.json`;

export const POE2_SOURCES = {
  mods: 'mods.json',
  modsByBase: 'mods_by_base.json',
  baseItems: 'base_items.json',
  uniques: 'uniques.json',
  stat: poe2Texts('stat'),
  endgame_map: poe2Texts('endgame_map_stat'),
  tablet: poe2Texts('tablet_stat'),
  sanctum_relic: poe2Texts('sanctum_relic_stat'),
} as const satisfies SourceFiles & Record<Poe2TranslationFile, string>;

const urlOf = (game: GameId, path: string): string =>
  path.startsWith('https://') ? path : repoeUrl(game) + path;

/** Name -> etag of every source, to find out whether anything is new. */
export async function sourceEtags<T extends SourceFiles>(
  web: Web,
  game: GameId,
  files: T,
): Promise<Record<keyof T, string>> {
  const entries = Object.entries(files).map(
    async ([name, path]) => [name, await web.etag(urlOf(game, path))] as const,
  );
  return Object.fromEntries(await Promise.all(entries)) as Record<keyof T, string>;
}

/** Downloads and parses all sources. Each must still be the version that `etags` names. */
export async function loadSources<T extends SourceFiles>(
  web: Web,
  game: GameId,
  files: T,
  etags: Record<keyof T, string>,
): Promise<Record<keyof T, unknown>> {
  const loaded: Record<string, unknown> = {};
  for (const [name, path] of Object.entries(files)) {
    const url = urlOf(game, path);
    const file = await web.get(url);
    if (!file) throw new Error(`${url}: HTTP 404`);
    if (!isSameFile(file.etag, etags[name]!)) {
      throw new Error(
        `${url} changed while the sources were read. The next run takes the new ones`,
      );
    }
    try {
      loaded[name] = JSON.parse(new TextDecoder().decode(file.body));
    } catch (err) {
      throw new Error(`${url} is not JSON`, { cause: err });
    }
    if (typeof loaded[name] !== 'object' || loaded[name] === null) {
      throw new Error(`${url} holds no data`);
    }
  }
  return loaded as Record<keyof T, unknown>;
}
