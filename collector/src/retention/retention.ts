/**
 * Retention (Phase 4, docs/ARCHITECTURE.md §6/§7).
 *
 * R2 has a 10 GB free-tier ceiling. Retention:
 *  - reports usage by key category (a single sized listing, no body fetches);
 *  - sweeps orphaned transient state — legacy raw shards / chunk files AND the
 *    v4 snapshot state file / per-worker result files — of any snapshot that is
 *    not the in-flight checkpoint snapshot (all of it is transient by
 *    definition), so this owns whatever a crashed publish or abort could leak
 *    (including the multi-hundred-MB state file a crash in transform's
 *    publish→delete window strands once its phase is already `published`);
 *  - moves the detail Parquet of every completed snapshot to the archive, oldest
 *    first, a few snapshots per run (archive/archiver.ts). It stays readable
 *    there, so its index.json entry keeps `hasDetail: true`. Only the snapshot
 *    being collected keeps its detail in R2. Aggregates, meta and index never move.
 *
 * Detail is never deleted without a verified copy. When archiving fails or is
 * switched off, it stays in R2, even over budget.
 */
import type { KeyCategory, SnapshotMeta, SnapshotRef } from '@classolek/shared';
import {
  chunkPrefix,
  classifyKey,
  isInFlight,
  parseChunkKey,
  parseDetailKey,
  parseRawKey,
  parseSnapshotStateKey,
  parseWorkerResultKey,
  rawShardPrefix,
  snapshotMetaPath,
  snapshotStatePath,
  workerResultPrefix,
} from '@classolek/shared';
import type { Clock } from '../rate-limit/clock.js';
import type { CheckpointStore } from '../checkpoint/store.js';
import { archiveTables } from '../archive/archiver.js';
import type { ArchiveStore } from '../archive/archive-store.js';
import { getJson, type ObjectInfo, type ObjectStore } from '../checkpoint/object-store.js';

/** Stop trying after this many failures: the archive is down, not one snapshot. */
const MAX_ARCHIVE_ERRORS = 3;

export interface RetentionConfig {
  /** Usage above this many bytes fails the run, which raises the alert. */
  budgetBytes: number;
}

export interface RetentionDeps {
  clock: Clock;
  objectStore: ObjectStore;
  checkpointStore: CheckpointStore;
  /** Absent = detail stays in R2. */
  archive?: { store: ArchiveStore; maxPerRun: number; log?: (message: string) => void };
}

export interface RetentionSummary {
  usageByPrefix: Record<KeyCategory, number>;
  totalBytes: number;
  budgetBytes: number;
  /** "<league>/<snapshotId>" of every snapshot whose detail moved to the archive. */
  snapshotsArchived: string[];
  /** One message per snapshot that could not be archived. It is still in R2. */
  archiveErrors: string[];
  /**
   * "<league>/<snapshotId>" of every orphaned transient group swept (raw /
   * chunk / snapshot-state / worker-result). A snapshot with more than one such
   * group appears once per group, mirroring the pre-existing raw+chunk behavior.
   */
  rawSnapshotsSwept: string[];
  bytesFreed: number;
}

interface DetailSnapshot {
  league: string;
  snapshotId: string;
  /** "<league>/<snapshotId>" — stable id for reporting. */
  ref: string;
  keys: string[];
  /** meta.complete — only a frozen snapshot may leave R2 for the archive. */
  complete: boolean;
  /** meta.completedAt epoch ms; -Infinity when there is none (treated oldest). */
  ageMs: number;
}

function emptyUsage(): Record<KeyCategory, number> {
  return {
    raw: 0,
    detail: 0,
    agg: 0,
    meta: 0,
    archive: 0,
    tree: 0,
    checkpoint: 0,
    roster: 0,
    'snapshot-state': 0,
    'worker-result': 0,
    chunk: 0,
    worker: 0,
    ip: 0,
    index: 0,
    economy: 0,
    other: 0,
  };
}

export async function runRetention(
  config: RetentionConfig,
  deps: RetentionDeps,
): Promise<RetentionSummary> {
  const store = deps.objectStore;
  const all = await store.listDetailed('');

  const usageByPrefix = emptyUsage();
  for (const info of all) usageByPrefix[classifyKey(info.key)] += info.size;
  let totalBytes = all.reduce((sum, info) => sum + info.size, 0);

  // 1. Sweep orphaned transient state (owns what a crashed publish/abort leaks):
  //    any group whose snapshot is not in-flight is garbage. Covers the v4
  //    state file / per-worker result files AND the legacy raw shards / chunk
  //    files, so a crash in transform's publish→delete window (manifest already
  //    `published`, so not in-flight) can no longer strand the state file
  //    forever. Each toPrefix below must produce the exact string added to the
  //    in-flight guard set for its category — that is the single-owner invariant.
  const inflightManifests = (await deps.checkpointStore.listAll()).filter((m) =>
    isInFlight(m.phase),
  );
  const inflight = new Set(
    inflightManifests.flatMap((m) => [
      rawShardPrefix(m.league, m.snapshotId),
      chunkPrefix(m.league, m.snapshotId),
      snapshotStatePath(m.league, m.snapshotId),
      workerResultPrefix(m.league, m.snapshotId),
    ]),
  );
  const rawSnapshotsSwept: string[] = [];
  let bytesFreed = 0;
  for (const [category, groups] of [
    ['raw', groupByPrefix(all, parseRawKey, rawShardPrefix)],
    ['chunk', groupByPrefix(all, parseChunkKey, chunkPrefix)],
    ['snapshot-state', groupByPrefix(all, parseSnapshotStateKey, snapshotStatePath)],
    ['worker-result', groupByPrefix(all, parseWorkerResultKey, workerResultPrefix)],
  ] as const) {
    for (const [prefix, group] of groups) {
      if (inflight.has(prefix)) continue;
      for (const key of group.keys) await store.delete(key);
      totalBytes -= group.bytes;
      usageByPrefix[category] -= group.bytes;
      bytesFreed += group.bytes;
      rawSnapshotsSwept.push(group.ref);
    }
  }

  // 2. Move the detail of completed snapshots to the archive, oldest first.
  const snapshotsArchived: string[] = [];
  const archiveErrors: string[] = [];
  if (deps.archive) {
    const backlog = (await loadDetailSnapshots(store, all))
      .filter((snap) => snap.complete)
      .sort((a, b) => a.ageMs - b.ageMs);
    for (const snap of backlog.slice(0, deps.archive.maxPerRun)) {
      if (archiveErrors.length >= MAX_ARCHIVE_ERRORS) break;
      try {
        const moved = await archiveTables(snap.league, snap.snapshotId, tablesOf(snap), {
          clock: deps.clock,
          objectStore: store,
          archiveStore: deps.archive.store,
          ...(deps.archive.log ? { log: deps.archive.log } : {}),
        });
        totalBytes -= moved.bytesFreed;
        usageByPrefix.detail -= moved.bytesFreed;
        bytesFreed += moved.bytesFreed;
        snapshotsArchived.push(snap.ref);
      } catch (err) {
        archiveErrors.push(`${snap.ref}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return {
    usageByPrefix,
    totalBytes,
    budgetBytes: config.budgetBytes,
    snapshotsArchived,
    archiveErrors,
    rawSnapshotsSwept,
    bytesFreed,
  };
}

/** Detail table names a snapshot had in R2 when it was listed. */
function tablesOf(snap: DetailSnapshot): string[] {
  return snap.keys.map((key) => key.slice(key.lastIndexOf('/') + 1).replace(/\.parquet$/, ''));
}

function groupByPrefix(
  all: ObjectInfo[],
  parse: (key: string) => SnapshotRef | undefined,
  toPrefix: (league: string, snapshotId: string) => string,
): Map<string, { ref: string; keys: string[]; bytes: number }> {
  const groups = new Map<string, { ref: string; keys: string[]; bytes: number }>();
  for (const info of all) {
    const ref = parse(info.key);
    if (!ref) continue;
    const prefix = toPrefix(ref.league, ref.snapshotId);
    const group = groups.get(prefix) ?? {
      ref: `${ref.league}/${ref.snapshotId}`,
      keys: [],
      bytes: 0,
    };
    group.keys.push(info.key);
    group.bytes += info.size;
    groups.set(prefix, group);
  }
  return groups;
}

async function loadDetailSnapshots(
  store: ObjectStore,
  all: ObjectInfo[],
): Promise<DetailSnapshot[]> {
  const groups = new Map<string, DetailSnapshot>();
  for (const info of all) {
    const ref = parseDetailKey(info.key);
    if (!ref) continue;
    const id = `${ref.league}/${ref.snapshotId}`;
    const snap =
      groups.get(id) ??
      ({
        league: ref.league,
        snapshotId: ref.snapshotId,
        ref: id,
        keys: [],
        complete: false,
        ageMs: 0,
      } satisfies DetailSnapshot);
    snap.keys.push(info.key);
    groups.set(id, snap);
  }
  // Age each snapshot by its published meta (robust across id formats).
  for (const snap of groups.values()) {
    const meta = await getJson<SnapshotMeta>(
      store,
      snapshotMetaPath(snap.league, snap.snapshotId),
    ).catch(() => undefined);
    snap.complete = meta?.complete === true;
    const ms = meta?.completedAt ? Date.parse(meta.completedAt) : Number.NaN;
    snap.ageMs = Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
  }
  return [...groups.values()];
}
