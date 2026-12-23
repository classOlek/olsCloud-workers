import { describe, expect, it } from 'vitest';
import { OfficialPoe2LadderSource, fetchServiceToken, oauthUserAgent } from './official.js';
import type { HttpClient, HttpRequest } from './types.js';

const UA = oauthUserAgent('my-client', 'contact@example.invalid');

function answering(body: unknown, status = 200): { http: HttpClient; requests: HttpRequest[] } {
  const requests: HttpRequest[] = [];
  const http: HttpClient = async (request) => {
    requests.push(request);
    return { status, headers: {}, body: JSON.stringify(body) };
  };
  return { http, requests };
}

/** Shaped after GGG's API reference; no real response has been seen yet. */
const ladder = (realm: string | undefined) => ({
  league: { id: 'Dawn', ...(realm === undefined ? {} : { realm }) },
  ladder: {
    total: 1000,
    entries: [
      {
        rank: 1,
        character: { id: 'c1', name: 'Frostfall', level: 97, class: 'Stormweaver' },
        account: { name: 'someone#1234' },
      },
    ],
  },
});

const fetchPage = (http: HttpClient) =>
  new OfficialPoe2LadderSource(http, { userAgent: UA, token: 't0ken' }).fetchPage({
    league: 'Rise & Fall',
    offset: 500,
    limit: 500,
  });

describe('OfficialPoe2LadderSource', () => {
  it('reads a PoE2 page', async () => {
    const { http, requests } = answering(ladder('poe2'));
    expect((await fetchPage(http)).result).toEqual({
      kind: 'ok',
      total: 1000,
      entries: [
        {
          rank: 1,
          account: 'someone#1234',
          character: 'Frostfall',
          class: 'Stormweaver',
          level: 97,
        },
      ],
    });
    expect(requests).toEqual([
      {
        url: 'https://api.pathofexile.com/league/Rise%20%26%20Fall/ladder?realm=poe2&offset=500&limit=500',
        headers: {
          'user-agent': 'OAuth my-client/0.1 (contact: contact@example.invalid)',
          authorization: 'Bearer t0ken',
        },
      },
    ]);
  });

  it.each(['pc', undefined])('refuses a page of realm %s', async (realm) => {
    await expect(fetchPage(answering(ladder(realm)).http)).rejects.toThrow(/PoE2 ladder/);
  });

  it('is fatal without the right scope', async () => {
    const { http } = answering({ error: { code: 8 } }, 403);
    expect((await fetchPage(http)).result).toEqual({ kind: 'fatal', status: 403 });
  });
});

describe('fetchServiceToken', () => {
  const client = { id: 'my-client', secret: 'a&b' };

  it('asks for the ladder scope', async () => {
    const { http, requests } = answering({ access_token: 't0ken' });
    expect(await fetchServiceToken(http, client, UA)).toBe('t0ken');
    expect(requests[0]).toMatchObject({
      method: 'POST',
      body: 'client_id=my-client&client_secret=a%26b&grant_type=client_credentials&scope=service%3Aleagues%3Aladder',
    });
  });

  it('fails without repeating the response', async () => {
    const { http } = answering({ error: 'invalid_client', hint: 'a&b' }, 401);
    await expect(fetchServiceToken(http, client, UA)).rejects.toThrow(
      /^GGG gave no OAuth token \(HTTP 401\)$/,
    );
  });
});
