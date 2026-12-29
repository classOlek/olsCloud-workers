/**
 * The planner's versioned folders in R2: `planner/<area>/<version>/…` and the pointer
 * `planner/<area>/current.json`. The web app decides how long a browser may keep
 * them: a version forever, the pointer never. So a version's files must not change.
 */
import { createHash } from 'node:crypto';
import { getJson, putJson, type ObjectStore } from '../checkpoint/object-store.js';

export const PLANNER_PREFIX = 'planner/';

export type PlannerArea = 'catalogs' | 'icons' | 'mod-weights';

export interface Pointer {
  version: string;
  builtAt: string;
  /** Icons only: 2 when the images are in `icons/art/`, absent when they are beside the index. */
  layout?: number;
}

/** What the consumer stored for a build. */
export const inputKey = (file: string): string => `${PLANNER_PREFIX}inputs/${file}`;

const UPLOADS_AT_ONCE = 8;

export const versionKey = (area: PlannerArea, version: string, file: string): string =>
  `${PLANNER_PREFIX}${area}/${version}/${file}`;

const pointerKey = (area: PlannerArea): string => `${PLANNER_PREFIX}${area}/current.json`;

export const readPointer = (store: ObjectStore, area: PlannerArea): Promise<Pointer | undefined> =>
  getJson<Pointer>(store, pointerKey(area));

export const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

/** Equal content has an equal version. `files` must not hold the time of the build. */
export function versionOf(files: Record<string, string>): string {
  const names = Object.keys(files).sort();
  return sha256(names.map((name) => `${name} ${sha256(files[name]!)}\n`).join('')).slice(0, 12);
}

/**
 * Stores a new version and then points at it. Older versions go first, all but the one a browser may
 * still be using, so that this also clears what an interrupted run left behind.
 */
export async function publishVersion(
  store: ObjectStore,
  area: PlannerArea,
  before: Pointer | undefined,
  next: Pointer,
  files: Record<string, string>,
): Promise<void> {
  if (before) await deleteOtherVersions(store, area, before.version);
  const encoder = new TextEncoder();
  await forEachLimit(Object.entries(files), UPLOADS_AT_ONCE, ([name, body]) =>
    store.put(versionKey(area, next.version, name), encoder.encode(body)),
  );
  await putJson(store, pointerKey(area), next);
}

async function deleteOtherVersions(
  store: ObjectStore,
  area: PlannerArea,
  keep: string,
): Promise<void> {
  const prefix = `${PLANNER_PREFIX}${area}/`;
  const old = (await store.listDetailed(prefix)).filter(({ key }) => {
    const [folder, ...rest] = key.slice(prefix.length).split('/');
    // Leaves `current.json` and `icons/art/` alone.
    return rest.length > 0 && /^[0-9a-f]{7,40}$/.test(folder!) && folder !== keep;
  });
  await forEachLimit(old, UPLOADS_AT_ONCE, ({ key }) => store.delete(key));
}

/** At most `limit` at once. After an error nothing new starts, and what runs is waited for. */
export async function forEachLimit<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  const queue = items.values();
  let failed = false;
  const lane = async (): Promise<void> => {
    for (const item of queue) {
      if (failed) return;
      try {
        await work(item);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const lanes = await Promise.allSettled(Array.from({ length: limit }, lane));
  const rejected = lanes.find((result) => result.status === 'rejected');
  if (rejected) throw rejected.reason;
}
