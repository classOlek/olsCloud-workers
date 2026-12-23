/**
 * Where a completed snapshot's detail Parquet went after it left R2. One small
 * mutable object per snapshot, beside the immutable meta.json. A table counts as
 * archived ONLY when it is listed here: the collector writes the entry after it
 * verified the copy and before it deletes the R2 object, so at every moment at
 * least one of the two places can serve the file.
 *
 * Versioned on its own: no snapshot file changes shape when it is archived, so
 * SCHEMA_VERSION does not move.
 */
export const ARCHIVE_VERSION = 1;

/** One archived table: a GitHub release asset holding the exact R2 bytes. */
export interface ArchivedTable {
  assetId: number;
  size: number;
  /** Lowercase hex SHA-256 of the file. */
  sha256: string;
}

/** archive.json at snapshotArchivePath(). */
export interface ArchiveFile {
  archiveVersion: typeof ARCHIVE_VERSION;
  /** owner/name of the repository whose releases hold the assets. */
  repo: string;
  releaseTag: string;
  updatedAt: string;
  /** Keyed by detail table name ("raw", "items", …). */
  tables: Record<string, ArchivedTable>;
}
