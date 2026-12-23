/**
 * ECONOMY POE.NINJA: cache every documented economy category of one game from
 * https://poe.ninja/docs/api into ONE file per league (economy/<league>.json).
 *
 * poe.ninja's usage guidelines (not GGG's X-Rate-Limit protocol) apply here:
 * responses are HTTP-cached ~5 min and the underlying poe1 data refreshes
 * ~every 15 min, so the workflow polls hourly; requests are sequential with a
 * politeness gap, carry the identifiable User-Agent (same contact rule as GGG
 * traffic — hard rule #1 in spirit), and back off on 429/5xx.
 *
 * A league's file is written ALL-OR-NOTHING: one fetch pass either produces a
 * complete snapshot (every category present, one fetchedAt) or leaves the last
 * good file untouched and fails the run — a partially-overwritten cache would
 * silently drop categories readers already relied on.
 */
import type {
  EconomyEndpointKey,
  EconomyIndexFile,
  EconomySnapshotFile,
  GameId,
} from '@classolek/shared';
import { ECONOMY_INDEX_PATH, ECONOMY_SCHEMA_VERSION, economyPath } from '@classolek/shared';
import type { Clock } from '../rate-limit/clock.js';
import type { HttpClient } from '../sources/types.js';
import { getJson, putJson, type ObjectStore } from '../checkpoint/object-store.js';

/**
 * Fallback league list used only when the caller does not supply one. The
 * economy CLI derives the real list at runtime (Supabase leagues endpoint,
 * narrowed to what poe.ninja tracks — see economy/leagues-source.ts), so this
 * is just a sane default for a direct caller.
 *
 * It is deliberately the permanent Standard alone: a challenge league named
 * here goes stale the moment that league ends, and a default that silently
 * points at a dead league is worse than one that under-covers.
 */
export const ECONOMY_LEAGUES: readonly string[] = ['Standard'];

const DEFAULT_BASE_URL = 'https://poe.ninja';

/**
 * poe.ninja's own index of the leagues it tracks an economy for. This is the
 * authority on coverage, and it is NOT the same set as "leagues that exist":
 * poe.ninja tracks only the trade variants (e.g. Allflame, Hardcore Allflame,
 * Standard, Hardcore) — never SSF or Ruthless.
 *
 * The distinction matters because an untracked league is not an error here:
 * every overview answers HTTP 200 with an EMPTY result for one, so a caller
 * that asks anyway spends a full category pass (~86 requests) to write a file
 * full of nothing. Intersecting against this index up front is what keeps the
 * request budget proportional to the data that actually exists.
 */
export const economyLeaguesPath = (game: GameId): string => `/${game}/api/economy/leagues`;

/**
 * Fetch the league ids poe.ninja tracks. Throws on any unusable response —
 * caching the wrong league set should fail the run (and fire its alert) rather
 * than quietly narrow or widen coverage.
 */
export async function fetchTrackedLeagues(
  config: { userAgent: string; game: GameId; baseUrl?: string },
  deps: { http: HttpClient },
): Promise<string[]> {
  const url = `${config.baseUrl ?? DEFAULT_BASE_URL}${economyLeaguesPath(config.game)}`;
  const res = await deps.http({ url, headers: { 'user-agent': config.userAgent } });
  if (res.status !== 200) {
    throw new Error(
      `poe.ninja leagues index returned HTTP ${res.status}: ${res.body.slice(0, 200)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    throw new Error('poe.ninja leagues index returned invalid JSON');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('poe.ninja leagues index returned a non-array body');
  }

  const ids = parsed
    .map((entry) =>
      typeof entry === 'object' && entry !== null ? (entry as { id?: unknown }).id : undefined,
    )
    .filter((id): id is string => typeof id === 'string' && id !== '');
  if (ids.length === 0) {
    throw new Error('poe.ninja leagues index contained no league ids');
  }
  return ids;
}

export interface EconomyEndpoint {
  key: EconomyEndpointKey;
  path: string;
  types: readonly string[];
}

/**
 * The documented poe1 endpoint groups and their accepted `type` values,
 * transcribed from https://poe.ninja/docs/api (there is no discovery endpoint
 * for the lists — the docs page is the contract).
 */
export const POE1_ECONOMY_ENDPOINTS: readonly EconomyEndpoint[] = [
  {
    key: 'exchange',
    path: '/poe1/api/economy/exchange/current/overview',
    types: [
      'Currency',
      'Fragment',
      'Runegraft',
      'AllflameEmber',
      'Tattoo',
      'Omen',
      'DjinnCoin',
      'DivinationCard',
      'Artifact',
      'Oil',
      'DeliriumOrb',
      'Scarab',
      'Astrolabe',
      'Fossil',
      'Resonator',
      'Essence',
    ],
  },
  {
    key: 'stashItem',
    path: '/poe1/api/economy/stash/current/item/overview',
    types: [
      'Wombgift',
      'Incubator',
      'UniqueWeapon',
      'UniqueArmour',
      'UniqueAccessory',
      'UniqueFlask',
      'UniqueJewel',
      'ForbiddenJewel',
      'ShrineBelt',
      'UniqueTincture',
      'UniqueRelic',
      'SkillGem',
      'ImbuedGem',
      'ClusterJewel',
      'Map',
      'BlightedMap',
      'BlightRavagedMap',
      'UniqueMap',
      'ValdoMap',
      'Invitation',
      'Memory',
      'IncursionTemple',
      'BaseType',
      'Beast',
      'Vial',
    ],
  },
  {
    key: 'stashCurrency',
    path: '/poe1/api/economy/stash/current/currency/overview',
    types: ['Currency', 'Fragment'],
  },
];

/**
 * PoE2's categories, each seen returning rows on 2026-12-23 (scripts/diagnostics/probe-poe2.ts).
 * Prices are in divine orbs, not chaos. An unknown exchange type answers 200 with no lines, an
 * unknown stash type 404.
 */
export const POE2_ECONOMY_ENDPOINTS: readonly EconomyEndpoint[] = [
  {
    key: 'exchange',
    path: '/poe2/api/economy/exchange/current/overview',
    types: [
      'Currency',
      'Fragments',
      'Abyss',
      'UncutGems',
      'LineageSupportGems',
      'Essences',
      'SoulCores',
      'Idols',
      'Runes',
      'Ritual',
      'Expedition',
      'Delirium',
      'Breach',
      'Verisium',
    ],
  },
  {
    key: 'stashItem',
    path: '/poe2/api/economy/stash/current/item/overview',
    types: [
      'UniqueWeapons',
      'UniqueArmours',
      'UniqueAccessories',
      'UniqueFlasks',
      'UniqueCharms',
      'UniqueJewels',
      'UniqueSanctumRelics',
      'UniqueTablets',
      'PrecursorTablets',
    ],
  },
];

const ENDPOINTS: Record<GameId, readonly EconomyEndpoint[]> = {
  poe1: POE1_ECONOMY_ENDPOINTS,
  poe2: POE2_ECONOMY_ENDPOINTS,
};

export interface EconomyConfig {
  userAgent: string;
  game: GameId;
  leagues?: readonly string[];
  /** Defaults to the real host; overridable so tests stay self-descriptive. */
  baseUrl?: string;
  /** Politeness gap between consecutive requests (ms). */
  requestGapMillis?: number;
  /** Attempts per category before it counts as failed (429/5xx only). */
  maxAttempts?: number;
}

export interface EconomyDeps {
  clock: Clock;
  http: HttpClient;
  objectStore: ObjectStore;
  log: (message: string) => void;
}

export interface EconomyCategoryFailure {
  endpoint: EconomyEndpointKey;
  type: string;
  reason: string;
}

export interface EconomyLeagueResult {
  league: string;
  /** Categories fetched successfully (== the full list when written). */
  categoriesFetched: number;
  failures: EconomyCategoryFailure[];
  /** True when the complete snapshot replaced economy/<league>.json. */
  written: boolean;
  /** Set when written. */
  fetchedAt?: string;
  /** poe.ninja lists the league but has no currency prices for it: not collected, not a failure. */
  empty?: boolean;
}

export interface EconomySummary {
  leagues: EconomyLeagueResult[];
  requestCount: number;
}

/** Something was written, and every league that has prices was. */
export function economyComplete(summary: EconomySummary): boolean {
  return (
    summary.leagues.some((league) => league.written) &&
    summary.leagues.every((league) => league.written || league.empty === true)
  );
}

function hasLines(overview: unknown): boolean {
  const lines = (overview as { lines?: unknown } | null)?.lines;
  return Array.isArray(lines) && lines.length > 0;
}

const DEFAULT_REQUEST_GAP_MILLIS = 300;
const DEFAULT_MAX_ATTEMPTS = 3;
/** Cap a Retry-After wait so one hostile header can't stall the whole run. */
const MAX_RETRY_WAIT_MILLIS = 60_000;

export class EconomyCollector {
  private readonly baseUrl: string;
  private readonly leagues: readonly string[];
  private readonly requestGapMillis: number;
  private readonly maxAttempts: number;
  private requestCount = 0;

  constructor(
    private readonly config: EconomyConfig,
    private readonly deps: EconomyDeps,
  ) {
    this.baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
    this.leagues = config.leagues ?? ECONOMY_LEAGUES;
    this.requestGapMillis = config.requestGapMillis ?? DEFAULT_REQUEST_GAP_MILLIS;
    this.maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /** One full pass: every category for every league, one file per league. */
  async runOnce(): Promise<EconomySummary> {
    const leagues: EconomyLeagueResult[] = [];
    for (const league of this.leagues) {
      leagues.push(await this.collectLeague(league));
    }
    if (this.config.game === 'poe2') await this.writeIndex(leagues);
    return { leagues, requestCount: this.requestCount };
  }

  /** A league that failed keeps its last good file, and so its place in the index. */
  private async writeIndex(results: EconomyLeagueResult[]): Promise<void> {
    if (!results.some((result) => result.fetchedAt)) return;
    const store = this.deps.objectStore;
    const before = (await getJson<EconomyIndexFile>(store, ECONOMY_INDEX_PATH))?.leagues ?? [];
    const leagues = results.flatMap(({ league, fetchedAt }) => {
      const known = fetchedAt ?? before.find((entry) => entry.league === league)?.fetchedAt;
      return known === undefined ? [] : [{ league, fetchedAt: known }];
    });
    const file: EconomyIndexFile = {
      schemaVersion: ECONOMY_SCHEMA_VERSION,
      game: this.config.game,
      leagues,
    };
    await putJson(store, ECONOMY_INDEX_PATH, file);
  }

  private async collectLeague(league: string): Promise<EconomyLeagueResult> {
    const categories: EconomySnapshotFile['categories'] = {
      exchange: {},
      stashItem: {},
      stashCurrency: {},
    };
    const failures: EconomyCategoryFailure[] = [];
    let fetched = 0;

    for (const endpoint of ENDPOINTS[this.config.game]) {
      for (const type of endpoint.types) {
        const url =
          `${this.baseUrl}${endpoint.path}` +
          `?league=${encodeURIComponent(league)}&type=${encodeURIComponent(type)}`;
        const outcome = await this.fetchCategory(url);
        if (outcome.kind === 'ok') {
          // PoE2's index lists leagues nobody trades in. Currency comes first and every economy has
          // it, so one request is enough to know. PoE1 keeps writing what it is given.
          const first = fetched === 0 && failures.length === 0;
          if (this.config.game === 'poe2' && first && !hasLines(outcome.data)) {
            this.deps.log(`${league}: no prices, skipped`);
            return { league, categoriesFetched: 0, failures: [], written: false, empty: true };
          }
          categories[endpoint.key][type] = outcome.data;
          fetched += 1;
        } else {
          failures.push({ endpoint: endpoint.key, type, reason: outcome.reason });
          this.deps.log(`${league}: ${endpoint.key}/${type} failed (${outcome.reason})`);
        }
      }
    }

    // All-or-nothing: a partial pass keeps the last good file (see header).
    const written = failures.length === 0;
    const fetchedAt = new Date(this.deps.clock.now()).toISOString();
    if (written) {
      const file: EconomySnapshotFile = {
        schemaVersion: ECONOMY_SCHEMA_VERSION,
        game: this.config.game,
        league,
        fetchedAt,
        categories,
      };
      await putJson(this.deps.objectStore, economyPath(league), file);
      this.deps.log(`${league}: wrote ${economyPath(league)} (${fetched} categories)`);
    }
    return {
      league,
      categoriesFetched: fetched,
      failures,
      written,
      ...(written ? { fetchedAt } : {}),
    };
  }

  private async fetchCategory(
    url: string,
  ): Promise<{ kind: 'ok'; data: unknown } | { kind: 'failed'; reason: string }> {
    let reason = 'unreachable';
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      // Politeness gap before every request (including retries): sequential,
      // never bursty — poe.ninja asks for reasonable volume, not a protocol.
      await this.deps.clock.sleep(this.requestGapMillis);
      this.requestCount += 1;
      let res;
      try {
        res = await this.deps.http({
          url,
          headers: { 'user-agent': this.config.userAgent },
        });
      } catch (err) {
        reason = `fetch error: ${err instanceof Error ? err.message : String(err)}`;
        await this.backoff(attempt);
        continue;
      }

      if (res.status === 200) {
        try {
          return { kind: 'ok', data: JSON.parse(res.body) };
        } catch {
          reason = 'invalid JSON';
          await this.backoff(attempt);
          continue;
        }
      }
      if (res.status === 429) {
        // Honor Retry-After when present; a repeat past maxAttempts fails the
        // category (and thereby the run) rather than hammering on.
        const retryAfter = Number.parseFloat(res.headers['retry-after'] ?? '');
        const waitMillis = Number.isFinite(retryAfter)
          ? Math.min(retryAfter * 1000, MAX_RETRY_WAIT_MILLIS)
          : this.backoffMillis(attempt);
        reason = 'throttled (429)';
        await this.deps.clock.sleep(waitMillis);
        continue;
      }
      if (res.status >= 500) {
        reason = `server error (${res.status})`;
        await this.backoff(attempt);
        continue;
      }
      // Any other 4xx is a contract mismatch (unknown type / moved route) —
      // retrying cannot fix it, so fail the category immediately and loudly.
      return { kind: 'failed', reason: `unexpected status ${res.status}` };
    }
    return { kind: 'failed', reason };
  }

  private backoffMillis(attempt: number): number {
    return 2 ** attempt * 1000;
  }

  private backoff(attempt: number): Promise<void> {
    return this.deps.clock.sleep(this.backoffMillis(attempt));
  }
}
