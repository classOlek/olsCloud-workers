/**
 * ArchiveStore over GitHub releases. The only file that knows GitHub's API.
 *
 * Every request retries transient failures (5xx, 429, a rate-limiting 403, a
 * dropped connection) and honours Retry-After. An upload is the exception: a
 * failed one can leave an empty asset behind that blocks the name, so it throws
 * and the archiver cleans up before it tries again.
 */
import type { ArchiveAsset, ArchiveStore } from './archive-store.js';

const API = 'https://api.github.com';
const UPLOADS = 'https://uploads.github.com';
const MAX_ATTEMPTS = 5;
const MAX_RETRY_AFTER_MS = 120_000;
/** GitHub asks for at least a second between requests that create content. */
const WRITE_GAP_MS = 1_000;

export interface GitHubArchiveOptions {
  /** owner/name */
  repo: string;
  token: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface RawAsset {
  id: number;
  name: string;
  size: number;
  state: string;
  digest?: string | null;
}

export class GitHubArchiveStore implements ArchiveStore {
  readonly repo: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: GitHubArchiveOptions) {
    this.repo = options.repo;
    this.fetchFn = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async openRelease(tag: string): Promise<number> {
    const existing = await this.releaseByTag(tag);
    if (existing !== undefined) return existing;
    const res = await this.request('POST', `${API}/repos/${this.repo}/releases`, {
      json: { tag_name: tag, name: tag, make_latest: 'false' },
      // 422: a retried create that had already succeeded.
      accept: [201, 422],
    });
    if (res.status === 201) return ((await res.json()) as { id: number }).id;
    const created = await this.releaseByTag(tag);
    if (created === undefined) throw new Error(`GitHub refused to create release ${tag}`);
    return created;
  }

  private async releaseByTag(tag: string): Promise<number | undefined> {
    const res = await this.request(
      'GET',
      `${API}/repos/${this.repo}/releases/tags/${encodeURIComponent(tag)}`,
      { accept: [200, 404] },
    );
    if (res.status === 404) return undefined;
    return ((await res.json()) as { id: number }).id;
  }

  async listAssets(releaseId: number): Promise<ArchiveAsset[]> {
    const res = await this.request(
      'GET',
      `${API}/repos/${this.repo}/releases/${releaseId}/assets?per_page=100`,
      { accept: [200] },
    );
    return ((await res.json()) as RawAsset[]).map((a) => ({
      id: a.id,
      name: a.name,
      size: a.size,
      sha256: a.digest?.startsWith('sha256:') ? a.digest.slice('sha256:'.length) : undefined,
      complete: a.state === 'uploaded',
    }));
  }

  async upload(releaseId: number, name: string, body: Uint8Array): Promise<void> {
    await this.request(
      'POST',
      `${UPLOADS}/repos/${this.repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`,
      { body, accept: [201], attempts: 1 },
    );
  }

  async deleteAsset(assetId: number): Promise<void> {
    await this.request('DELETE', `${API}/repos/${this.repo}/releases/assets/${assetId}`, {
      accept: [204, 404],
    });
  }

  private async request(
    method: string,
    url: string,
    init: { json?: unknown; body?: Uint8Array; accept: number[]; attempts?: number },
  ): Promise<Response> {
    const attempts = init.attempts ?? MAX_ATTEMPTS;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'snapshot-archiver',
    };
    if (init.json !== undefined) headers['Content-Type'] = 'application/json';
    if (init.body) headers['Content-Type'] = 'application/octet-stream';
    const body = init.body ?? (init.json !== undefined ? JSON.stringify(init.json) : null);
    // Keep the query out of errors; the path is enough to find the call.
    const what = `${method} ${new URL(url).pathname}`;

    for (let attempt = 1; ; attempt += 1) {
      if (method !== 'GET') await this.sleep(WRITE_GAP_MS);
      let res: Response | undefined;
      let failure: string;
      try {
        res = await this.fetchFn(url, { method, headers, body: body as BodyInit | null });
        if (init.accept.includes(res.status)) return res;
        failure = `${res.status} ${(await res.text()).slice(0, 300)}`;
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }
      if (attempt >= attempts || (res && !isTransient(res))) {
        throw new Error(`GitHub ${what} failed: ${failure}`);
      }
      await this.sleep(retryDelay(res, attempt));
    }
  }
}

function isTransient(res: Response): boolean {
  if (res.status >= 500 || res.status === 429) return true;
  // A 403 is a rate limit only when it says so; otherwise the token is wrong.
  return (
    res.status === 403 &&
    (res.headers.has('retry-after') || res.headers.get('x-ratelimit-remaining') === '0')
  );
}

function retryDelay(res: Response | undefined, attempt: number): number {
  const retryAfter = Number(res?.headers.get('retry-after') ?? Number.NaN);
  if (Number.isFinite(retryAfter)) return Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS);
  return 2_000 * 2 ** (attempt - 1);
}
