/**
 * Moves detail tables of one completed snapshot out of R2 into a release.
 *
 * The order is what makes it safe: upload → verify the store's own SHA-256 →
 * write archive.json → and ONLY THEN delete from R2. A crash anywhere leaves
 * the file readable, and running the same call again finishes the job: an asset
 * that is already there and matches is not uploaded twice.
 */
import { createHash } from 'node:crypto';
import type { ArchivedTable, ArchiveFile, SnapshotMeta } from '@classolek/shared';
import {
  ARCHIVE_VERSION,
  snapshotArchivePath,
  snapshotDetailPath,
  snapshotMetaPath,
} from '@classolek/shared';
import type { Clock } from '../rate-limit/clock.js';
import { getJson, putJson, type ObjectStore } from '../checkpoint/object-store.js';
import type { ArchiveAsset, ArchiveStore } from './archive-store.js';

const UPLOAD_ATTEMPTS = 3;

export interface ArchiverDeps {
  clock: Clock;
  objectStore: ObjectStore;
  archiveStore: ArchiveStore;
  log?: (message: string) => void;
}

/** Tag-safe release name; archive.json records it, so nothing parses it back. */
export function archiveReleaseTag(league: string, snapshotId: string): string {
  return `${league.replace(/[^A-Za-z0-9._-]+/g, '-')}-${snapshotId}`;
}

/**
 * Archive `tables` of one snapshot and delete them from R2. Tables that R2 does
 * not hold are ignored. Throws, with nothing deleted that is not archived, when
 * the snapshot is not complete or a copy cannot be verified.
 */
export async function archiveTables(
  league: string,
  snapshotId: string,
  tables: readonly string[],
  deps: ArchiverDeps,
): Promise<{ bytesFreed: number }> {
  const { objectStore, archiveStore } = deps;
  const ref = `${league}/${snapshotId}`;
  const metaKey = snapshotMetaPath(league, snapshotId);
  const metaBytes = await objectStore.get(metaKey);
  if (!metaBytes) throw new Error(`${ref}: no meta.json`);
  const meta = JSON.parse(new TextDecoder().decode(metaBytes)) as SnapshotMeta;
  if (meta.complete !== true) throw new Error(`${ref}: not complete, must not be archived`);

  const archivePath = snapshotArchivePath(league, snapshotId);
  const previous = await getJson<ArchiveFile>(objectStore, archivePath);
  if (previous && previous.repo !== archiveStore.repo) {
    throw new Error(`${ref}: already archived in ${previous.repo}, not ${archiveStore.repo}`);
  }

  const tag = archiveReleaseTag(league, snapshotId);
  const releaseId = await archiveStore.openRelease(tag);
  // A release must make sense without R2: meta.json says what it is.
  await ensureAsset(archiveStore, releaseId, 'meta.json', metaBytes);

  const moved: Record<string, ArchivedTable> = {};
  const keys: string[] = [];
  let bytesFreed = 0;
  for (const table of tables) {
    const key = snapshotDetailPath(league, snapshotId, table);
    const body = await objectStore.get(key);
    if (!body) continue;
    moved[table] = await ensureAsset(archiveStore, releaseId, `${table}.parquet`, body);
    keys.push(key);
    bytesFreed += body.byteLength;
    deps.log?.(`${ref}: ${table} verified (${body.byteLength} bytes)`);
  }
  if (keys.length === 0) return { bytesFreed: 0 };

  const file: ArchiveFile = {
    archiveVersion: ARCHIVE_VERSION,
    repo: archiveStore.repo,
    releaseTag: tag,
    updatedAt: new Date(deps.clock.now()).toISOString(),
    tables: { ...previous?.tables, ...moved },
  };
  await putJson(objectStore, archivePath, file, true);

  for (const key of keys) await objectStore.delete(key);
  return { bytesFreed };
}

/** Make sure the release holds exactly these bytes under this name. */
async function ensureAsset(
  store: ArchiveStore,
  releaseId: number,
  name: string,
  body: Uint8Array,
): Promise<ArchivedTable> {
  const sha256 = createHash('sha256').update(body).digest('hex');
  const matches = (a: ArchiveAsset): boolean =>
    a.complete && a.size === body.byteLength && a.sha256 === sha256;

  let lastError: unknown;
  for (let attempt = 0; attempt <= UPLOAD_ATTEMPTS; attempt += 1) {
    const existing = (await store.listAssets(releaseId)).find((a) => a.name === name);
    if (existing && matches(existing)) {
      return { assetId: existing.id, size: body.byteLength, sha256 };
    }
    if (attempt === UPLOAD_ATTEMPTS) break;
    if (existing) await store.deleteAsset(existing.id);
    try {
      await store.upload(releaseId, name, body);
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `${name}: copy could not be verified` +
      (lastError instanceof Error ? ` (${lastError.message})` : ''),
  );
}
