/**
 * The admin panel's pause switches: `config/controls.json`, written by the panel only.
 *
 * The external scheduler honours them for the workers it dispatches. A workflow that GitHub schedules by
 * itself has to read its own switch, and does so only on a scheduled run: *Run now* works on a
 * paused worker too.
 */
import type { GameId } from '@classolek/shared';
import { getJson, type ObjectStore } from '../checkpoint/object-store.js';

export const CONTROLS_KEY = 'config/controls.json';

/**
 * No file or no entry means that nobody has paused the worker. A file that cannot be understood
 * throws: the worker may be paused.
 */
export async function isPaused(bucket: ObjectStore, game: GameId, type: string): Promise<boolean> {
  const doc = await getJson<{ workers?: Record<string, { paused?: unknown }> } | null>(
    bucket,
    CONTROLS_KEY,
  );
  if (doc === undefined) return false;
  const workers = doc?.workers;
  if (typeof workers !== 'object' || workers === null || Array.isArray(workers)) {
    throw new Error(`${CONTROLS_KEY}: "workers" must be an object`);
  }
  const id = `${game}.${type}`;
  const control = workers[id];
  if (control === undefined) return false;
  if (typeof control?.paused !== 'boolean') {
    throw new Error(`${CONTROLS_KEY}: "paused" of ${id} must be true or false`);
  }
  return control.paused;
}
