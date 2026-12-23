import { createHash } from 'node:crypto';
import type { ArchiveAsset, ArchiveStore } from './archive-store.js';

interface StoredAsset {
  id: number;
  releaseId: number;
  name: string;
  body: Uint8Array;
  complete: boolean;
}

/** Working in-memory archive for tests (prefer fakes over mocks). */
export class MemoryArchiveStore implements ArchiveStore {
  readonly repo = 'owner/archive';
  readonly releases = new Map<string, number>();
  readonly assets = new Map<number, StoredAsset>();
  uploads = 0;
  private nextId = 1;

  openRelease(tag: string): Promise<number> {
    const id = this.releases.get(tag) ?? this.nextId++;
    this.releases.set(tag, id);
    return Promise.resolve(id);
  }

  listAssets(releaseId: number): Promise<ArchiveAsset[]> {
    return Promise.resolve(
      [...this.assets.values()]
        .filter((a) => a.releaseId === releaseId)
        .map((a) => ({
          id: a.id,
          name: a.name,
          size: a.body.byteLength,
          sha256: createHash('sha256').update(a.body).digest('hex'),
          complete: a.complete,
        })),
    );
  }

  upload(releaseId: number, name: string, body: Uint8Array): Promise<void> {
    for (const a of this.assets.values()) {
      if (a.releaseId === releaseId && a.name === name) {
        return Promise.reject(new Error(`already_exists: ${name}`));
      }
    }
    this.uploads += 1;
    this.seed(releaseId, name, body, true);
    return Promise.resolve();
  }

  deleteAsset(assetId: number): Promise<void> {
    this.assets.delete(assetId);
    return Promise.resolve();
  }

  /** Test helper: put an asset in place directly, e.g. a broken-off upload. */
  seed(releaseId: number, name: string, body: Uint8Array, complete: boolean): number {
    const id = this.nextId++;
    this.assets.set(id, { id, releaseId, name, body: body.slice(), complete });
    return id;
  }
}
