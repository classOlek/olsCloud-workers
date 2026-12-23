/**
 * The release-shaped surface the archiver needs. GitHub sits behind it
 * (github-archive-store.ts), so tests run against the in-memory fake and the
 * archive could move elsewhere without touching the archiver.
 */

/** One stored file. `sha256` is what the STORE computed, never our own claim. */
export interface ArchiveAsset {
  id: number;
  name: string;
  size: number;
  sha256: string | undefined;
  /** False for the empty leftover of an upload that broke off. */
  complete: boolean;
}

export interface ArchiveStore {
  /** owner/name, recorded in archive.json. */
  readonly repo: string;
  /** The release for a tag, created when missing. Returns its id. */
  openRelease(tag: string): Promise<number>;
  listAssets(releaseId: number): Promise<ArchiveAsset[]>;
  /** Fails when an asset with that name exists. */
  upload(releaseId: number, name: string, body: Uint8Array): Promise<void>;
  deleteAsset(assetId: number): Promise<void>;
}
