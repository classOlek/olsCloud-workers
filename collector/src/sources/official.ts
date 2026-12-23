/**
 * GGG's documented ladder, `GET /league/<league>/ladder`, for PoE2.
 * https://www.pathofexile.com/developer/docs/reference#leagues
 *
 * It needs a registered confidential client with the scope `service:leagues:ladder`. It returns at
 * most 500 entries per request and the top 1,000 per league.
 *
 * GGG's older public endpoints ignore `realm=poe2` and answer 200 with PoE1's ladder, so a page is
 * accepted only if its league says that it is PoE2.
 */
import { classifyResponse } from './classify.js';
import { fetchLadder } from './legacy.js';
import type { HttpClient, LadderQuery, LadderResult, LadderSource, Observed } from './types.js';

const TOKEN_URL = 'https://www.pathofexile.com/oauth/token';
const API_BASE = 'https://api.pathofexile.com';
const SCOPE = 'service:leagues:ladder';

export interface OAuthClient {
  id: string;
  secret: string;
}

/** The User-Agent GGG asks of registered clients: `OAuth <client id>/<version> (contact: <address>)`. */
export function oauthUserAgent(clientId: string, contact: string): string {
  return `OAuth ${clientId}/0.1 (contact: ${contact})`;
}

/** A token of the client itself. Never logs the response: it holds the token. */
export async function fetchServiceToken(
  http: HttpClient,
  client: OAuthClient,
  userAgent: string,
): Promise<string> {
  const res = await http({
    url: TOKEN_URL,
    method: 'POST',
    headers: { 'user-agent': userAgent, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: client.id,
      client_secret: client.secret,
      grant_type: 'client_credentials',
      scope: SCOPE,
    }).toString(),
  });
  const category = classifyResponse(res);
  const token =
    category.tag === 'json' && (category.data as { access_token?: unknown } | null)?.access_token;
  if (typeof token !== 'string' || token === '') {
    throw new Error(`GGG gave no OAuth token (HTTP ${res.status})`);
  }
  return token;
}

export class OfficialPoe2LadderSource implements LadderSource {
  constructor(
    private readonly http: HttpClient,
    private readonly config: { userAgent: string; token: string },
  ) {}

  fetchPage(query: LadderQuery): Promise<Observed<LadderResult>> {
    const url =
      `${API_BASE}/league/${encodeURIComponent(query.league)}/ladder` +
      `?realm=poe2&offset=${query.offset}&limit=${query.limit}`;
    return fetchLadder(
      this.http,
      {
        url,
        headers: {
          'user-agent': this.config.userAgent,
          authorization: `Bearer ${this.config.token}`,
        },
      },
      poe2Ladder,
    );
  }
}

/** The `ladder` object of a response that is about PoE2. Throws for any other game. */
function poe2Ladder(data: unknown): unknown {
  const body = data as { league?: { realm?: unknown } | null; ladder?: unknown } | null;
  const realm = body?.league?.realm;
  if (realm !== 'poe2') {
    throw new Error(`asked for a PoE2 ladder, got realm ${JSON.stringify(realm)}: nothing written`);
  }
  return body?.ladder;
}
