/**
 * Keeps the price engine up to date with the newest release of Exiled Exchange 2 (EE2). Three jobs of
 * one workflow: `checkEngine` says whether there is something to build, a job without secrets builds and
 * tries it (`collector/engine/build.ts`), and `publishEngine` stores the file, which it never runs.
 */
import { listKeys, getJson, putJson, type ObjectStore } from '../checkpoint/object-store.js';
import type { Clock } from '../rate-limit/clock.js';
import type { HttpClient } from '../sources/types.js';
import { countItems, countStats, TRADE_DATA_URL, TRADE_STATS_PATH } from '../trade/trade-lists.js';
import { ENGINE_POINTER, ENGINE_PREFIX, sha256Of, type EngineInfo } from './engine.js';
import { PublicError } from './public-error.js';

/** Names the status file. */
export const PRICE_ENGINE_WORKER = 'price-engine';

/** Raise it after a change in `collector/engine/`, or the next run finds nothing to do. */
export const BUILDER_VERSION = 1;

/** Below the game's prefix. */
interface StoreDeps {
  store: ObjectStore;
}

/** The version of a release tag. It becomes a part of keys and commands, so nothing else may pass. */
export function versionOf(tag: string): string {
  const version = /^v(\d{1,6}\.\d{1,6}\.\d{1,6})$/.exec(tag)?.[1];
  if (version === undefined) throw new PublicError('the newest release of EE2 has an unusual tag');
  return version;
}

export async function isEngineCurrent(tag: string, { store }: StoreDeps): Promise<boolean> {
  const version = versionOf(tag);
  const info = await getJson<EngineInfo>(store, ENGINE_POINTER);
  return info?.version === version && info.builder === BUILDER_VERSION;
}

/**
 * The trade site's lists of items and stats, which EE2 asks for when it starts. The stats are those that
 * `trade-lists` stored; the items take one request, for each engine that is built.
 */
export async function tradeDataForBuild(
  config: { userAgent: string },
  { store, http }: StoreDeps & { http: HttpClient },
): Promise<{ items: Uint8Array; stats: Uint8Array }> {
  const stats = await store.get(TRADE_STATS_PATH);
  if (!stats) throw new PublicError('the list of stats of the trade site is not stored yet');
  countStats(JSON.parse(new TextDecoder().decode(stats)));
  const { status, body } = await http({
    url: `${TRADE_DATA_URL}/items`,
    headers: { 'user-agent': config.userAgent, accept: 'application/json' },
  });
  if (status !== 200) throw new PublicError(`the trade site's list of items: HTTP ${status}`);
  countItems(JSON.parse(body));
  return { items: new TextEncoder().encode(body), stats };
}

/** The pointer is written last. The engine before stays for a run that has just read the old pointer. */
export async function publishEngine(
  tag: string,
  file: Uint8Array,
  { store, clock }: StoreDeps & { clock: Clock },
): Promise<EngineInfo> {
  if (file.byteLength === 0) throw new PublicError('the built price engine is empty');
  const before = await getJson<EngineInfo>(store, ENGINE_POINTER);
  const version = versionOf(tag);
  const info: EngineInfo = {
    version,
    // The builder too: a file never changes, so nobody can read one that does not fit the pointer.
    key: `${ENGINE_PREFIX}${version}-${BUILDER_VERSION}.cjs`,
    sha256: sha256Of(file),
    builtAt: new Date(clock.now()).toISOString(),
    builder: BUILDER_VERSION,
  };
  await store.put(info.key, file);
  await putJson(store, ENGINE_POINTER, info, true);
  const keep = [ENGINE_POINTER, info.key, before?.key];
  for (const key of await listKeys(store, ENGINE_PREFIX)) {
    if (!keep.includes(key)) await store.delete(key);
  }
  return info;
}
