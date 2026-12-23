/**
 * Archive ONE snapshot's detail by hand, or check an archived one. Without
 * --apply it only reports: is the token there and does it reach the repo, which
 * snapshots still have detail in R2, and what archive.json files say
 * compared with the releases.
 *
 *   script = scripts/diagnostics/archive-snapshot.ts
 *   args   = (none) | --apply <league>/<snapshotId>
 *
 * Env (injected by the ClaudeDiagnostics workflow): R2_*, ARCHIVE_WRITE_TOKEN.
 */
import type { ArchiveFile, IndexFile } from '@classolek/shared';
import { INDEX_PATH, parseDetailKey, snapshotArchivePath } from '@classolek/shared';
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

  const detailInR2 = async (): Promise<Map<string, string[]>> => {
    const tables = new Map<string, string[]>();
    for (const { key } of await objectStore.listDetailed('snapshots/')) {
      const ref = parseDetailKey(key);
      if (!ref) continue;
      const id = `${ref.league}/${ref.snapshotId}`;
      const table = key.slice(key.lastIndexOf('/') + 1).replace(/\.parquet$/, '');
      tables.set(id, [...(tables.get(id) ?? []), table]);
    }
    return tables;
  };

  if (apply) {
    const [league, snapshotId] = (target ?? '').split('/');
    if (!league || !snapshotId) throw new Error('--apply needs <league>/<snapshotId>');
    const result = await archiveTables(
      league,
      snapshotId,
      (await detailInR2()).get(target!) ?? [],
      {
        clock: systemClock,
        objectStore,
        archiveStore: new GitHubArchiveStore({
          repo: config.archiveRepo,
          token: env('ARCHIVE_WRITE_TOKEN'),
        }),
        log: console.log,
      },
    );
    console.log(`moved ${result.bytesFreed} bytes`);
  }

  const inR2 = await detailInR2();
  const index = await getJson<IndexFile>(objectStore, INDEX_PATH);
  for (const { league, snapshots } of index?.leagues ?? []) {
    for (const { snapshotId, complete } of snapshots) {
      const tables = inR2.get(`${league}/${snapshotId}`);
      const archive = await getJson<ArchiveFile>(
        objectStore,
        snapshotArchivePath(league, snapshotId),
      );
      if (!tables && !archive) continue;
      console.log(
        `${league}/${snapshotId}  complete=${complete}  in R2: ${tables?.join(',') ?? '-'}` +
          (archive ? `  archived: ${Object.keys(archive.tables).join(',')}` : ''),
      );
    }
  }
  console.log(apply ? '\nDone.' : '\nDone. This run changed nothing.');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
