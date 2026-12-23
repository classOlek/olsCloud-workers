import { describe, expect, it } from 'vitest';
import { GitHubArchiveStore } from './github-archive-store.js';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
}

function setup(responses: (Response | Error)[]): {
  store: GitHubArchiveStore;
  calls: Call[];
  sleeps: number[];
} {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const store = new GitHubArchiveStore({
    repo: 'owner/archive',
    token: 'secret-token',
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    fetch: (input, init) => {
      calls.push({
        method: init?.method ?? 'GET',
        url: String(input),
        headers: init?.headers as Record<string, string>,
      });
      const next = responses.shift();
      if (!next) throw new Error('unexpected request');
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
  });
  return { store, calls, sleeps };
}

const json = (body: unknown, status = 200, headers = {}): Response =>
  new Response(JSON.stringify(body), { status, headers });

describe('GitHubArchiveStore', () => {
  it('reuses an existing release and creates a missing one', async () => {
    const found = setup([json({ id: 7 })]);
    expect(await found.store.openRelease('t')).toBe(7);

    const missing = setup([json({}, 404), json({ id: 8 }, 201)]);
    expect(await missing.store.openRelease('t')).toBe(8);
    expect(missing.calls.map((c) => c.method)).toEqual(['GET', 'POST']);
  });

  it('reads the digest GitHub computed, and marks unfinished uploads', async () => {
    const { store } = setup([
      json([
        { id: 1, name: 'a', size: 3, state: 'uploaded', digest: 'sha256:abc' },
        { id: 2, name: 'b', size: 0, state: 'starter', digest: null },
      ]),
    ]);
    expect(await store.listAssets(7)).toEqual([
      { id: 1, name: 'a', size: 3, sha256: 'abc', complete: true },
      { id: 2, name: 'b', size: 0, sha256: undefined, complete: false },
    ]);
  });

  it('waits as long as Retry-After says, and rides out dropped connections', async () => {
    const { store, sleeps } = setup([
      json({}, 403, { 'retry-after': '30' }),
      new Error('ECONNRESET'),
      json([]),
    ]);
    expect(await store.listAssets(7)).toEqual([]);
    expect(sleeps).toEqual([30_000, 4_000]);
  });

  it('does not retry a refused token, nor an upload', async () => {
    const refused = setup([json({ message: 'Bad credentials' }, 401)]);
    await expect(refused.store.listAssets(7)).rejects.toThrow(/401 .*Bad credentials/);

    const upload = setup([json({}, 502)]);
    await expect(upload.store.upload(7, 'raw.parquet', new Uint8Array(1))).rejects.toThrow(/502/);
    expect(upload.calls).toHaveLength(1);
    expect(upload.calls[0]!.url).toMatch(/^https:\/\/uploads\.github\.com\//);
  });
});
