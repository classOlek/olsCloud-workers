/**
 * The item icons, in layout 2: every image is at `planner/icons/art/<file>` once, and a version is
 * only an index of names and art paths. An image's name holds its art path and a hash of its bytes.
 * The path lets a later run find what an interrupted one has stored; the hash keeps the name honest
 * for a browser that keeps the image forever.
 *
 * An image is downloaded once. If GGG redraws an item, delete its file in `icons/art/` to get the
 * new one.
 */
import type { GameId } from '@classolek/shared';
import { getJson, type ObjectStore } from '../checkpoint/object-store.js';
import { ICON_PLACEHOLDER } from './icon-placeholder.js';
import { forEachLimit, PLANNER_PREFIX, sha256, versionKey, type Pointer } from './planner-store.js';
import type { RepoeBaseItems, RepoeUniques } from './repoe.js';
import { repoeUrl } from './sources.js';
import { ordinal } from './text.js';
import type { Web } from './web.js';

export interface IconIndex {
  /** Lower-cased art path (`Item.RenderArt` of the bots) -> file. */
  byArt: Record<string, string>;
  /** Item name -> file. */
  byName: Record<string, string>;
}

export interface IconBuild {
  index: IconIndex;
  /** Distinct images in the index. */
  files: number;
  downloaded: number;
  /** Art that the source names but does not have. */
  missing: number;
  /** Entries only the current set has. */
  carriedOver: number;
}

const ART_PREFIX = `${PLANNER_PREFIX}icons/art/`;
const PLACEHOLDER_KEY = `${ART_PREFIX}placeholder.svg`;
const DOWNLOADS_AT_ONCE = 4;
const COPIES_AT_ONCE = 8;

export interface IconDeps {
  web: Web;
  /** The game's own data. */
  store: ObjectStore;
  log: (message: string) => void;
}

export async function buildIcons(
  game: GameId,
  source: { baseItems: RepoeBaseItems; uniques: RepoeUniques },
  current: Pointer | undefined,
  deps: IconDeps,
): Promise<IconBuild> {
  const { store, web, log } = deps;
  const currentIndex = await readCurrentIndex(store, current);
  const art = new ArtFolder(store);
  await art.list();

  const { paths, nameToArt } = wantedArt(source);
  const byArt = new Map<string, string>();
  let downloaded = 0;
  let missing = 0;
  await forEachLimit([...paths], DOWNLOADS_AT_ONCE, async ([key, path]) => {
    let file = art.find(key, 'webp');
    if (file === undefined) {
      const image = await web.get(imageUrl(game, path));
      if (!image) {
        missing++;
        return;
      }
      if (!isWebp(image.body)) throw new Error(`${imageUrl(game, path)} is not a WebP image`);
      file = await art.add(key, 'webp', image.body);
      if (++downloaded % 500 === 0) log(`${downloaded} images downloaded`);
    }
    byArt.set(key, file);
  });

  const byName = new Map<string, string>();
  for (const [name, key] of nameToArt) {
    const file = byArt.get(key);
    if (file !== undefined) byName.set(name, file);
  }
  const carriedOver = await carryOver(currentIndex, current, { byArt, byName }, art, store);

  if (!art.has('placeholder.svg')) {
    await store.put(PLACEHOLDER_KEY, new TextEncoder().encode(ICON_PLACEHOLDER));
  }
  const sorted = (map: Map<string, string>): Record<string, string> =>
    Object.fromEntries([...map].sort(([a], [b]) => ordinal(a, b)));
  return {
    index: { byArt: sorted(byArt), byName: sorted(byName) },
    files: new Set([...byArt.values(), ...byName.values()]).size,
    downloaded,
    missing,
    carriedOver,
  };
}

async function readCurrentIndex(
  store: ObjectStore,
  current: Pointer | undefined,
): Promise<IconIndex> {
  if (!current) return { byArt: {}, byName: {} };
  const key = versionKey('icons', current.version, 'index.json');
  const index = await getJson<IconIndex>(store, key);
  // Without it we would drop the icons that only the current set has.
  if (!index?.byArt || !index.byName) throw new Error(`the current icon index ${key} is missing`);
  return index;
}

function wantedArt(source: { baseItems: RepoeBaseItems; uniques: RepoeUniques }): {
  /** Lower-cased art path -> the path as RePoE writes it. */
  paths: Map<string, string>;
  nameToArt: Map<string, string>;
} {
  const paths = new Map<string, string>();
  const nameToArt = new Map<string, string>();
  const add = (path: string | undefined): string | undefined => {
    if (!path?.toLowerCase().endsWith('.dds')) return undefined;
    const key = path.toLowerCase();
    if (!paths.has(key)) paths.set(key, path);
    return key;
  };
  // A name can have several items. A released one shows what players see.
  const items = Object.values(source.baseItems);
  for (const released of [true, false]) {
    for (const item of items) {
      if ((item.release_state === 'released') !== released) continue;
      const key = add(item.visual_identity?.dds_file);
      if (key && item.name && !nameToArt.has(item.name)) nameToArt.set(item.name, key);
    }
  }
  for (const unique of Object.values(source.uniques)) add(unique.visual_identity?.dds_file);
  return { paths, nameToArt };
}

/** Adds the current set's entries that the source lacks, and moves images of the old layout. */
async function carryOver(
  currentIndex: IconIndex,
  current: Pointer | undefined,
  next: { byArt: Map<string, string>; byName: Map<string, string> },
  art: ArtFolder,
  store: ObjectStore,
): Promise<number> {
  const artOfFile = new Map(Object.entries(currentIndex.byArt).map(([key, file]) => [file, key]));
  const moved = new Map<string, string>();
  const entries = (['byArt', 'byName'] as const).flatMap((map) =>
    Object.entries(currentIndex[map])
      .filter(([key]) => !next[map].has(key))
      .map(([key, file]) => ({ map, key, file })),
  );

  const files = new Set(entries.map(({ file }) => file));
  await forEachLimit([...files], COPIES_AT_ONCE, async (file) => {
    if (current?.layout === 2) {
      if (!art.has(file)) throw new Error(`${ART_PREFIX}${file} is missing`);
      moved.set(file, file);
      return;
    }
    const key = artOfFile.get(file) ?? file;
    const stored = next.byArt.get(key) ?? art.find(key, 'png');
    if (stored !== undefined) {
      moved.set(file, stored);
      return;
    }
    const from = versionKey('icons', current!.version, file);
    const image = await store.get(from);
    if (!image) throw new Error(`${from} is missing`);
    moved.set(file, await art.add(key, 'png', image));
  });
  for (const { map, key, file } of entries) next[map].set(key, moved.get(file)!);
  return entries.length;
}

/** What `icons/art/` holds. */
class ArtFolder {
  private readonly files = new Set<string>();
  /** Art path and type -> file. */
  private readonly byArt = new Map<string, string>();

  constructor(private readonly store: ObjectStore) {}

  async list(): Promise<void> {
    for (const { key } of await this.store.listDetailed(ART_PREFIX)) {
      this.remember(key.slice(ART_PREFIX.length));
    }
  }

  has(file: string): boolean {
    return this.files.has(file);
  }

  find(artPath: string, type: 'webp' | 'png'): string | undefined {
    return this.byArt.get(`${stemOf(artPath)}.${type}`);
  }

  async add(artPath: string, type: 'webp' | 'png', image: Uint8Array): Promise<string> {
    const file = `${stemOf(artPath)}.${sha256(image).slice(0, 12)}.${type}`;
    await this.store.put(ART_PREFIX + file, image);
    this.remember(file);
    return file;
  }

  private remember(file: string): void {
    this.files.add(file);
    const parts = /^(.+)\.[0-9a-f]{12}\.(\w+)$/.exec(file);
    if (parts) this.byArt.set(`${parts[1]}.${parts[2]}`, file);
  }
}

/**
 * "art/2ditems/amulets/ahn artifact.dds" -> "art.2ditems.amulets.ahn~20artifact". Two paths never
 * get the same name, and a URL needs no escapes for it.
 */
function stemOf(artPath: string): string {
  return artPath
    .replace(/\.(dds|png)$/, '')
    .replace(/[^a-z0-9_/-]/g, (ch) => `~${ch.codePointAt(0)!.toString(16)}`)
    .replace(/\//g, '.');
}

const imageUrl = (game: GameId, path: string): string =>
  repoeUrl(game) + encodeURI(path.replace(/\.dds$/i, '.webp')).replace(/[?#]/g, encodeURIComponent);

/** GitHub Pages could answer 200 with a page of text. */
const isWebp = (body: Uint8Array): boolean =>
  new TextDecoder('latin1').decode(body.slice(0, 4)) === 'RIFF' &&
  new TextDecoder('latin1').decode(body.slice(8, 12)) === 'WEBP';
