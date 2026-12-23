import { describe, expect, it } from 'vitest';
import { Poe2LadderSource } from './poe2-website.js';
import type { HttpClient, HttpRequest } from './types.js';

function answering(body: unknown, status = 200): { http: HttpClient; requests: HttpRequest[] } {
  const requests: HttpRequest[] = [];
  const http: HttpClient = async (request) => {
    requests.push(request);
    return { status, headers: {}, body: JSON.stringify(body) };
  };
  return { http, requests };
}

/** The shape seen on 2026-12-23 (scripts/diagnostics/probe-poe2-characters.ts), names invented. */
const ladder = (realm: string | undefined) => ({
  context: {
    league: { id: 'Dawn', name: 'Dawn', ...(realm === undefined ? {} : { realm }) },
    ladder: {
      total: 3,
      entries: [1, 2, 3].map((rank) => ({
        rank,
        dead: false,
        public: rank === 1,
        character: {
          id: `c${rank}`,
          name: `Hero${rank}`,
          level: 97,
          class: 'Monk3',
          experience: 1,
        },
        account: { name: `someone#${rank}` },
      })),
    },
  },
});

const fetchPage = (http: HttpClient, offset = 0, limit = 1000) =>
  new Poe2LadderSource(http, { userAgent: 'test/1' }).fetchPage({
    league: 'Rise & Fall',
    offset,
    limit,
  });

describe('Poe2LadderSource', () => {
  it('reads the ladder', async () => {
    const { http, requests } = answering(ladder('poe2'));
    const { result } = await fetchPage(http);
    expect(result).toMatchObject({ kind: 'ok', total: 3 });
    expect(result.kind === 'ok' && result.entries).toHaveLength(3);
    expect(result.kind === 'ok' && result.entries[0]).toEqual({
      rank: 1,
      account: 'someone#1',
      character: 'Hero1',
      class: 'Monk3',
      level: 97,
    });
    expect(requests).toEqual([
      {
        url: 'https://pathofexile2.com/internal-api/content/game-ladder/id/Rise%20%26%20Fall',
        headers: { 'user-agent': 'test/1' },
      },
    ]);
  });

  it('gives the part that was asked for, because the endpoint has no paging', async () => {
    const { result } = await fetchPage(answering(ladder('poe2')).http, 1, 1);
    expect(result.kind === 'ok' && result.entries.map((e) => e.rank)).toEqual([2]);
  });

  it.each(['pc', undefined])('refuses a ladder of realm %s', async (realm) => {
    await expect(fetchPage(answering(ladder(realm)).http)).rejects.toThrow(/PoE2 ladder/);
  });

  it('is fatal for a league that does not exist', async () => {
    const { http } = answering({ error: 'not found' }, 404);
    expect((await fetchPage(http)).result).toEqual({ kind: 'fatal', status: 404 });
  });
});
