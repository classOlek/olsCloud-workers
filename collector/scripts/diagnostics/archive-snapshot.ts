/**
 * Archive ONE snapshot's raw table by hand, or check an archived one. Without
 * --apply it only reports: is the token there and does it reach the repo, which
 * completed snapshots still have raw in R2, and what archive.json files say
 * compared with the releases.
 *
 *   script = scripts/diagnostics/archive-snapshot.ts
 *   args   = (none) | --apply <league>/<snapshotId>
 *
 * Env (injected by the ClaudeDiagnostics workflow): R2_*, ARCHIVE_WRITE_TOKEN.
 */
import type { ArchiveFile, IndexFile } from '@classolek/shared';
import { INDEX_PATH, snapshotArchivePath, snapshotDetailPath } from '@classolek/shared';
import { archiveTables } from '../../src/archive/archiver.js';
import { GitHubArchiveStore } from '../../src/archive/github-archive-store.js';
import { getJson } from '../../src/checkpoint/object-store.js';
import { S3ObjectStore } from '../../src/checkpoint/s3-store.js';
import { loadConfig } from '../../src/config-file.js';
import { systemClock } from '../../src/rate-limit/clock.js';

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing env ${name}`);
  return value;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const objectStore = new S3ObjectStore({
    bucket: env('R2_BUCKET'),
    endpoint: env('R2_ENDPOINT'),
    accessKeyId: env('R2_ACCESS_KEY_ID'),
    secretAccessKey: env('R2_SECRET_ACCESS_KEY'),
  });
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const target = args.find((a) => !a.startsWith('--'));

  const token = process.env['ARCHIVE_WRITE_TOKEN']?.trim();
  console.log(`ARCHIVE_WRITE_TOKEN: ${token ? 'set' : 'NOT SET'}`);
  if (token) {
    const res = await fetch(`https://api.github.com/repos/${config.archiveRepo}`, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'snapshot-archiver' },
    });
    console.log(`GET ${config.archiveRepo}: ${res.status}`);
  }

  if (apply) {
    const [league, snapshotId] = (target ?? '').split('/');
    if (!league || !snapshotId) throw new Error('--apply needs <league>/<snapshotId>');
    const result = await archiveTables(league, snapshotId, ['raw'], {
      clock: systemClock,
      objectStore,
      archiveStore: new GitHubArchiveStore({
        repo: config.archiveRepo,
        token: env('ARCHIVE_WRITE_TOKEN'),
      }),
      log: console.log,
    });
    console.log(`moved ${result.bytesFreed} bytes`);
  }

  const inR2 = new Map(
    (await objectStore.listDetailed('snapshots/')).map((o) => [o.key, o.size] as const),
  );
  const index = await getJson<IndexFile>(objectStore, INDEX_PATH);
  for (const { league, snapshots } of index?.leagues ?? []) {
    for (const { snapshotId, complete } of snapshots) {
      const raw = inR2.get(snapshotDetailPath(league, snapshotId, 'raw'));
      const archivePath = snapshotArchivePath(league, snapshotId);
      const archive = inR2.has(archivePath)
        ? await getJson<ArchiveFile>(objectStore, archivePath)
        : undefined;
      if (raw === undefined && !archive) continue;
      console.log(
        `${league}/${snapshotId}  complete=${complete}  raw in R2: ${raw ?? '-'}` +
          (archive ? `  archived: ${JSON.stringify(archive.tables)}` : ''),
      );
    }
  }
  console.log(apply ? '\nDone.' : '\nDone. This run changed nothing.');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
