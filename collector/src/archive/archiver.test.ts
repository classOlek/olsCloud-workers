import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ArchiveFile } from '@classolek/shared';
import { snapshotArchivePath, snapshotDetailPath, snapshotMetaPath } from '@classolek/shared';
import { MemoryObjectStore, getJson, putJson } from '../checkpoint/object-store.js';
import { FakeClock } from '../rate-limit/clock.js';
import { archiveReleaseTag, archiveTables, type ArchiverDeps } from './archiver.js';
import { MemoryArchiveStore } from './memory-archive-store.js';

const LEAGUE = 'Settlers of Kalguur';
const ID = '2026-07-01T00-00-00-000Z';
const RAW_KEY = snapshotDetailPath(LEAGUE, ID, 'raw');
const RAW = new TextEncoder().encode('the raw parquet bytes');
const RAW_SHA = createHash('sha256').update(RAW).digest('hex');

async function setup(complete = true): Promise<{
  r2: MemoryObjectStore;
  archive: MemoryArchiveStore;
  deps: ArchiverDeps;
}> {
  const r2 = new MemoryObjectStore();
  await putJson(r2, snapshotMetaPath(LEAGUE, ID), { complete });
  await r2.put(RAW_KEY, RAW);
  const archive = new MemoryArchiveStore();
  const clock = new FakeClock(Date.parse('2026-07-18T00:00:00.000Z'));
  return { r2, archive, deps: { clock, objectStore: r2, archiveStore: archive } };
}

/** The rule the whole design rests on: R2 or a listed, intact copy has it. */
async function expectReadable(r2: MemoryObjectStore, archive: MemoryArchiveStore): Promise<void> {
  if (await r2.get(RAW_KEY)) return;
  const file = (await getJson<ArchiveFile>(r2, snapshotArchivePath(LEAGUE, ID)))!;
  expect(archive.assets.get(file.tables['raw']!.assetId)!.body).toEqual(RAW);
}

describe('archiveTables', () => {
  it('moves a table: verified copy, archive.json, then gone from R2', async () => {
    const { r2, archive, deps } = await setup();
    const result = await archiveTables(LEAGUE, ID, ['raw', 'not-there'], deps);

    expect(result.bytesFreed).toBe(RAW.byteLength);
    expect(await r2.get(RAW_KEY)).toBeUndefined();
    const file = (await getJson<ArchiveFile>(r2, snapshotArchivePath(LEAGUE, ID)))!;
    expect(file).toMatchObject({
      archiveVersion: 1,
      repo: 'owner/archive',
      releaseTag: `Settlers-of-Kalguur-${ID}`,
    });
    expect(Object.keys(file.tables)).toEqual(['raw']);
    expect(file.tables['raw']).toMatchObject({ size: RAW.byteLength, sha256: RAW_SHA });
    expect([...archive.assets.values()].map((a) => a.name)).toEqual(['meta.json', 'raw.parquet']);
    await expectReadable(r2, archive);
  });

  it('adds later tables without losing the earlier ones', async () => {
    const { r2, deps } = await setup();
    await archiveTables(LEAGUE, ID, ['raw'], deps);
    await r2.put(snapshotDetailPath(LEAGUE, ID, 'items'), new Uint8Array(5));
    await archiveTables(LEAGUE, ID, ['items'], deps);
    const file = (await getJson<ArchiveFile>(r2, snapshotArchivePath(LEAGUE, ID)))!;
    expect(Object.keys(file.tables).sort()).toEqual(['items', 'raw']);
  });

  it('refuses a snapshot that is still being collected', async () => {
    const { r2, archive, deps } = await setup(false);
    await expect(archiveTables(LEAGUE, ID, ['raw'], deps)).rejects.toThrow(/not complete/);
    expect(await r2.get(RAW_KEY)).toEqual(RAW);
    expect(archive.releases.size).toBe(0);
  });

  it('stays readable after a crash at any step, and the next run finishes', async () => {
    // Fail the Nth mutating call, for every N until a run gets through.
    for (let failAt = 1; ; failAt += 1) {
      const { r2, archive, deps } = await setup();
      let calls = 0;
      const crashing = <T extends object>(target: T, methods: string[]): T =>
        new Proxy(target, {
          get(obj, prop) {
            const value: unknown = Reflect.get(obj, prop, obj);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]): unknown => {
              if (methods.includes(String(prop))) {
                calls += 1;
                if (calls >= failAt) return Promise.reject(new Error('crash'));
              }
              return (value as (...a: unknown[]) => unknown).apply(obj, args);
            };
          },
        });
      const crashed = await archiveTables(LEAGUE, ID, ['raw'], {
        ...deps,
        objectStore: crashing(r2, ['put', 'delete']),
        archiveStore: crashing(archive, ['openRelease', 'upload', 'deleteAsset']),
      }).then(
        () => false,
        () => true,
      );
      await expectReadable(r2, archive);
      if (!crashed) {
        expect(failAt).toBeGreaterThan(5); // release, meta, raw, archive.json, delete
        return;
      }
      await archiveTables(LEAGUE, ID, ['raw'], deps);
      expect(await r2.get(RAW_KEY)).toBeUndefined();
      expect(archive.uploads).toBeLessThanOrEqual(2); // never uploaded twice
      await expectReadable(r2, archive);
    }
  });

  it('replaces a broken-off upload and a file with the wrong content', async () => {
    for (const complete of [true, false]) {
      const { r2, archive, deps } = await setup();
      const release = await archive.openRelease(archiveReleaseTag(LEAGUE, ID));
      const bad = archive.seed(release, 'raw.parquet', new Uint8Array(RAW.byteLength), complete);
      await archiveTables(LEAGUE, ID, ['raw'], deps);
      expect(archive.assets.has(bad)).toBe(false);
      await expectReadable(r2, archive);
    }
  });

  it('keeps the R2 file when the copy never matches', async () => {
    const { r2, archive, deps } = await setup();
    const listAssets = archive.listAssets.bind(archive);
    archive.listAssets = async (id) =>
      (await listAssets(id)).map((a) =>
        a.name === 'raw.parquet' ? { ...a, sha256: undefined } : a,
      );
    await expect(archiveTables(LEAGUE, ID, ['raw'], deps)).rejects.toThrow(/could not be verified/);
    expect(await r2.get(RAW_KEY)).toEqual(RAW);
    expect(await r2.get(snapshotArchivePath(LEAGUE, ID))).toBeUndefined();
  });
});
