/**
 * The PoE2 ladder, from the public endpoint behind the ladder page of pathofexile2.com. Like PoE1's
 * legacy endpoints it is undocumented and needs no login.
 *
 * It takes no paging: every answer is the whole ladder, at most 1,000 entries. PoE1's endpoints
 * cannot serve here. `/api/ladders` does not know PoE2's leagues, and where a league of that name
 * exists in PoE1 it ignores `realm=poe2` and answers with PoE1's ladder. So an answer is accepted
 * only if its league says that it is PoE2.
 */
import { fetchLadder } from './legacy.js';
import type { HttpClient, LadderQuery, LadderResult, LadderSource, Observed } from './types.js';

const LADDER_BASE = 'https://pathofexile2.com/internal-api/content/game-ladder/id';

export class Poe2LadderSource implements LadderSource {
  constructor(
    private readonly http: HttpClient,
    private readonly config: { userAgent: string },
  ) {}

  async fetchPage(query: LadderQuery): Promise<Observed<LadderResult>> {
    const page = await fetchLadder(
      this.http,
      {
        url: `${LADDER_BASE}/${encodeURIComponent(query.league)}`,
        headers: { 'user-agent': this.config.userAgent },
      },
      poe2Ladder,
    );
    if (page.result.kind !== 'ok') return page;
    const entries = page.result.entries.slice(query.offset, query.offset + query.limit);
    return { ...page, result: { ...page.result, entries } };
  }
}

/** The `ladder` object of an answer about PoE2. Throws for any other game. */
function poe2Ladder(data: unknown): unknown {
  const context = (data as { context?: { league?: { realm?: unknown }; ladder?: unknown } } | null)
    ?.context;
  const realm = context?.league?.realm;
  if (realm !== 'poe2') {
    throw new Error(`asked for a PoE2 ladder, got realm ${JSON.stringify(realm)}: nothing written`);
  }
  return context?.ladder;
}
