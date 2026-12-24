import { describe, expect, it } from 'vitest';
import type { ArchiveFile, IndexFile, SnapshotManifest, SnapshotMeta } from '@classolek/shared';
import {
  INDEX_PATH,
  SCHEMA_VERSION,
  chunkPath,
  economyPath,
  gamePrefix,
  rawShardPrefix,
  snapshotAggPath,
  snapshotArchivePath,
  snapshotDetailPath,
  snapshotMetaPath,
  snapshotStatePath,
  treeCachePath,
  workerResultPath,
  workerResultPrefix,
} from '@classolek/shared';
import { MemoryObjectStore, getJson, prefixedStore, putJson } from '../checkpoint/object-store.js';
import { CheckpointStore } from '../checkpoint/store.js';
import { FakeClock } from '../rate-limit/clock.js';
import { runRetention, type RetentionDeps } from './retention.js';
import { archiveTables } from '../archive/archiver.js';
import { MemoryArchiveStore } from '../archive/memory-archive-store.js';
import { TRADE_STATS_PATH } from '../trade/trade-lists.js';
import { fixtureManifest } from '../../test/helpers.js';

function bytes(n: number): Uint8Array {
  return new Uint8Array(n);
}

/** A legacy raw-shard key under raw/<league>/<id>/ (the retention sweep target). */
function legacyRawShard(league: string, snapshotId: string, seq = 0): string {
  return `${rawShardPrefix(league, snapshotId)}shard-${String(seq).padStart(3, '0')}.ndjson.gz`;
}

function makeDeps(store: MemoryObjectStore): RetentionDeps {
  return {
    clock: new FakeClock(Date.parse('2026-07-18T00:00:00.000Z')),
    objectStore: store,
    checkpointStore: new CheckpointStore(store),
  };
}

/** Seed a published snapshot: detail Parquet + aggregates + a real meta.json. */
async function seedSnapshot(
  store: MemoryObjectStore,
  league: string,
  id: string,
  completedAt: string,
  detailBytes: number,
): Promise<void> {
  for (const table of ['characters', 'items']) {
    await store.put(snapshotDetailPath(league, id, table), bytes(detailBytes));
  }
  await store.put(snapshotAggPath(league, id, 'class_distribution'), bytes(20));
  const meta: SnapshotMeta = {
    schemaVersion: SCHEMA_VERSION,
    snapshotId: id,
    league,
    depth: 100,
    ladderCapturedAt: completedAt,
    updatedAt: completedAt,
    completedAt,
    complete: true,
    coverage: { ok: 1, private: 0, dead: 0 },
    pendingCount: 0,
    skippedCount: 0,
    totalCharacters: 1,
    characterCount: 1,
    treeVersion: 't',
  };
  await putJson(store, snapshotMetaPath(league, id), meta, true);
}

async function seedIndexEntry(
  store: MemoryObjectStore,
  league: string,
  id: string,
  completedAt: string,
): Promise<void> {
  const existing = (await getJson<IndexFile>(store, INDEX_PATH)) ?? {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: '',
    leagues: [],
  };
  let entry = existing.leagues.find((l) => l.league === league);
  if (!entry) {
    entry = { league, snapshots: [] };
    existing.leagues.push(entry);
  }
  entry.snapshots.push({
    schemaVersion: SCHEMA_VERSION,
    snapshotId: id,
    ladderCapturedAt: completedAt,
    updatedAt: completedAt,
    completedAt,
    complete: true,
    depth: 100,
    totalCharacters: 1,
    coverage: { ok: 1, private: 0, dead: 0 },
    hasDetail: true,
  });
  await putJson(store, INDEX_PATH, existing, true);
}

function inflightManifest(league: string, id: string): SnapshotManifest {
  return fixtureManifest({
    snapshotId: id,
    league,
    depth: 100,
    ladderCapturedAt: '2026-07-18T00:00:00.000Z',
  });
}

describe('runRetention archiving', () => {
  const SNAPSHOT_BYTES = 2_000;
  const detailKeys = (store: MemoryObjectStore, id: string): string[] =>
    store.keys().filter((k) => k.startsWith(`snapshots/L/${id}/detail/`));

  async function seed(store: MemoryObjectStore, id: string, day: string): Promise<void> {
    await seedSnapshot(store, 'L', id, `2026-07-${day}T00:00:00.000Z`, SNAPSHOT_BYTES / 2);
    await seedIndexEntry(store, 'L', id, `2026-07-${day}T00:00:00.000Z`);
  }

  it('moves all detail of completed snapshots, the newest too, oldest first up to the cap', async () => {
    const store = new MemoryObjectStore();
    await seed(store, 's3', '03');
    await seed(store, 's1', '01');
    await seed(store, 's2', '02');
    const indexBefore = await getJson<IndexFile>(store, INDEX_PATH);
    const archiveStore = new MemoryArchiveStore();
    const deps = { ...makeDeps(store), archive: { store: archiveStore, maxPerRun: 2 } };

    const first = await runRetention({ budgetBytes: 9e9 }, deps);
    expect(first.snapshotsArchived).toEqual(['L/s1', 'L/s2']);
    expect(first.bytesFreed).toBe(2 * SNAPSHOT_BYTES);
    expect(first.usageByPrefix.detail).toBe(SNAPSHOT_BYTES);
    expect(detailKeys(store, 's3')).toHaveLength(2);

    const second = await runRetention({ budgetBytes: 9e9 }, deps);
    expect(second.snapshotsArchived).toEqual(['L/s3']);
    expect(detailKeys(store, 's3')).toEqual([]);
    expect(store.keys()).toContain(snapshotArchivePath('L', 's3'));
    // Aggregates, meta and the index stay, and the detail is still advertised.
    expect(store.keys().filter((k) => k.includes('/agg/'))).toHaveLength(3);
    expect(store.keys().filter((k) => k.endsWith('/meta.json'))).toHaveLength(3);
    expect(await getJson<IndexFile>(store, INDEX_PATH)).toEqual(indexBefore);

    expect((await runRetention({ budgetBytes: 9e9 }, deps)).snapshotsArchived).toEqual([]);
  });

  it('adds the other tables to a snapshot whose raw table moved earlier', async () => {
    const store = new MemoryObjectStore();
    await seed(store, 's1', '01');
    await store.put(snapshotDetailPath('L', 's1', 'raw'), bytes(50));
    const deps = {
      ...makeDeps(store),
      archive: { store: new MemoryArchiveStore(), maxPerRun: 10 },
    };
    await archiveTables('L', 's1', ['raw'], { ...deps, archiveStore: deps.archive.store });
    await runRetention({ budgetBytes: 9e9 }, deps);
    const file = (await getJson<ArchiveFile>(store, snapshotArchivePath('L', 's1')))!;
    expect(Object.keys(file.tables).sort()).toEqual(['characters', 'items', 'raw']);
    expect(detailKeys(store, 's1')).toEqual([]);
  });

  it('never touches a snapshot that is still being collected', async () => {
    const store = new MemoryObjectStore();
    await seed(store, 'live', '01');
    const key = snapshotMetaPath('L', 'live');
    const meta = (await getJson<SnapshotMeta>(store, key))!;
    await putJson(store, key, { ...meta, complete: false });
    const summary = await runRetention(
      { budgetBytes: 1 },
      { ...makeDeps(store), archive: { store: new MemoryArchiveStore(), maxPerRun: 10 } },
    );
    expect(summary).toMatchObject({ snapshotsArchived: [], archiveErrors: [] });
    expect(detailKeys(store, 'live')).toHaveLength(2);
  });

  it('deletes nothing when the archive is down or off, even over budget', async () => {
    const store = new MemoryObjectStore();
    for (const day of ['01', '02', '03', '04', '05']) await seed(store, `s${day}`, day);
    const before = store.keys();
    const down = new MemoryArchiveStore();
    down.openRelease = () => Promise.reject(new Error('GitHub is down'));
    const failed = await runRetention(
      { budgetBytes: 1 },
      { ...makeDeps(store), archive: { store: down, maxPerRun: 10 } },
    );
    expect(failed.archiveErrors).toHaveLength(3); // gives up, does not hammer
    expect(failed.bytesFreed).toBe(0);
    const off = await runRetention({ budgetBytes: 1 }, makeDeps(store));
    expect(off.bytesFreed).toBe(0);
    expect(store.keys()).toEqual(before);
  });
});

describe('runRetention raw sweep', () => {
  it('sweeps orphaned raw from a crashed publish, keeping the in-flight snapshot', async () => {
    const store = new MemoryObjectStore();
    const cs = new CheckpointStore(store);
    await cs.save(inflightManifest('Live', 'current'));
    await store.put(legacyRawShard('Live', 'current', 0), bytes(500));
    await store.put(legacyRawShard('Live', 'orphan', 0), bytes(700));
    await store.put(legacyRawShard('Live', 'orphan', 1), bytes(300));

    const summary = await runRetention({ budgetBytes: 1_000_000 }, makeDeps(store));

    expect(summary.rawSnapshotsSwept).toEqual(['Live/orphan']);
    expect(summary.bytesFreed).toBe(1000);
    expect(store.keys().some((k) => k.startsWith('raw/Live/orphan/'))).toBe(false);
    expect(store.keys().some((k) => k.startsWith('raw/Live/current/'))).toBe(true);
  });

  it('sweeps orphaned chunk files from a crashed abort, keeping the in-flight snapshot', async () => {
    const store = new MemoryObjectStore();
    const cs = new CheckpointStore(store);
    await cs.save(inflightManifest('Live', 'current'));
    await store.put(chunkPath('Live', 'current', 0), bytes(400));
    await store.put(chunkPath('Live', 'stale', 0), bytes(250));

    const summary = await runRetention({ budgetBytes: 1_000_000 }, makeDeps(store));

    expect(summary.rawSnapshotsSwept).toEqual(['Live/stale']);
    expect(summary.bytesFreed).toBe(250);
    expect(store.keys()).toContain(chunkPath('Live', 'current', 0));
    expect(store.keys()).not.toContain(chunkPath('Live', 'stale', 0));
  });
});

describe('runRetention v4 state/result sweep', () => {
  it('sweeps an orphaned state file + result files, keeping the in-flight snapshot', async () => {
    const store = new MemoryObjectStore();
    const cs = new CheckpointStore(store);
    await cs.save(inflightManifest('Live', 'current'));
    // In-flight snapshot's state file + result files: the ONLY copy of live
    // collected data — must NEVER be swept.
    await store.put(snapshotStatePath('Live', 'current'), bytes(600));
    await store.put(workerResultPath('Live', 'current', 0), bytes(120));
    // Orphan (no in-flight manifest) state file + result files — garbage.
    await store.put(snapshotStatePath('Live', 'orphan'), bytes(900));
    await store.put(workerResultPath('Live', 'orphan', 0), bytes(200));
    await store.put(workerResultPath('Live', 'orphan', 1), bytes(300));

    const summary = await runRetention({ budgetBytes: 1_000_000 }, makeDeps(store));

    // Orphan is reported once per swept group (state-file group + result prefix).
    expect(summary.rawSnapshotsSwept.filter((r) => r === 'Live/orphan')).toEqual([
      'Live/orphan',
      'Live/orphan',
    ]);
    expect(summary.bytesFreed).toBe(900 + 200 + 300);
    expect(store.keys()).not.toContain(snapshotStatePath('Live', 'orphan'));
    expect(store.keys().some((k) => k.startsWith(workerResultPrefix('Live', 'orphan')))).toBe(
      false,
    );
    // In-flight state + results untouched.
    expect(store.keys()).toContain(snapshotStatePath('Live', 'current'));
    expect(store.keys()).toContain(workerResultPath('Live', 'current', 0));
  });

  it('sweeps state + results of a published snapshot (the transform publish→delete crash leak)', async () => {
    const store = new MemoryObjectStore();
    const cs = new CheckpointStore(store);
    // Manifest already `published` → not in-flight → its stranded state/results
    // are garbage retention owns (the crash-in-publish→delete-window leak).
    await cs.save(
      fixtureManifest({
        snapshotId: 'done',
        league: 'Live',
        depth: 100,
        phase: 'published',
        ladderCapturedAt: '2026-07-18T00:00:00.000Z',
      }),
    );
    await store.put(snapshotStatePath('Live', 'done'), bytes(700));
    await store.put(workerResultPath('Live', 'done', 0), bytes(50));

    const summary = await runRetention({ budgetBytes: 1_000_000 }, makeDeps(store));

    expect(summary.rawSnapshotsSwept).toContain('Live/done');
    expect(summary.bytesFreed).toBe(750);
    expect(store.keys()).not.toContain(snapshotStatePath('Live', 'done'));
    expect(store.keys().some((k) => k.startsWith(workerResultPrefix('Live', 'done')))).toBe(false);
  });
});

describe('runRetention usage accounting', () => {
  it('counts PoE2 objects and leaves them alone', async () => {
    const store = new MemoryObjectStore();
    const poe2 = prefixedStore(store, gamePrefix('poe2'));
    await poe2.put(snapshotStatePath('L', 's1'), bytes(300));
    await poe2.put(economyPath('L'), bytes(200));
    await poe2.put(TRADE_STATS_PATH, bytes(50));
    await store.put('state/L/roster.json', bytes(100));

    const summary = await runRetention({ budgetBytes: 9e9 }, makeDeps(store));
    expect(summary.totalBytes).toBe(650);
    expect(summary.bytesFreed).toBe(0);
    expect(store.keys()).toHaveLength(4);
  });

  it('reports usage by category', async () => {
    const store = new MemoryObjectStore();
    const cs = new CheckpointStore(store);
    await seedSnapshot(store, 'Std', 's-1', '2026-07-01T00:00:00.000Z', 500);
    await cs.save(inflightManifest('Std', 's-live'));
    await store.put(legacyRawShard('Std', 's-live', 0), bytes(300));
    await store.put(treeCachePath('3.25'), bytes(64));
    await store.put(INDEX_PATH, bytes(15));

    const summary = await runRetention({ budgetBytes: 1_000_000 }, makeDeps(store));

    expect(summary.rawSnapshotsSwept).toEqual([]); // s-live raw is in-flight
    expect(summary.usageByPrefix.detail).toBe(1000);
    expect(summary.usageByPrefix.agg).toBe(20);
    expect(summary.usageByPrefix.meta).toBeGreaterThan(0);
    expect(summary.usageByPrefix.raw).toBe(300);
    expect(summary.usageByPrefix.tree).toBe(64);
    expect(summary.usageByPrefix.checkpoint).toBeGreaterThan(0);
    expect(summary.usageByPrefix.index).toBe(15);
  });
});
