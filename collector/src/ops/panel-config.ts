/**
 * The configuration one run uses, resolved from every place a value can come from.
 *
 * Later wins:
 *   1. config/collector.json + config/leagues.json, or config/poe2.json for PoE2 (checked in)
 *   2. for PoE1, repository Actions variables (`COLLECTOR_*`, see config-file.ts)
 *   3. the dashboard's admin panel: config/<game>.json and config/shared.json in R2
 *   4. the inputs of a manual dispatch (`COLLECTOR_INPUT_LEAGUE` / `_DEPTH`)
 *
 * The dashboard is the only writer of the `config/` objects; the collector only reads them.
 *
 * **One configuration per run.** Workers own characters by `ordinal % workerCount`, so two jobs of
 * one run that disagree on the count would fetch some characters twice and others never. The
 * `coordinate` step therefore resolves the configuration once and hands it to the other jobs as
 * `COLLECTOR_RUN_CONFIG`; a job that is given one uses it and reads nothing else.
 */
import type { GameId } from '@classolek/shared';
import { getJson, type ObjectStore } from '../checkpoint/object-store.js';
import {
  loadGameConfig,
  parseConfig,
  parseLeagues,
  type CollectorConfig,
  type ConfigEnv,
} from '../config-file.js';

/** The game of this run. An unknown name stops it, so that no game is collected as the other. */
export function gameOf(env: ConfigEnv): GameId {
  const game = env['COLLECTOR_GAME']?.trim() || 'poe1';
  if (game !== 'poe1' && game !== 'poe2') throw new Error(`unknown COLLECTOR_GAME: ${game}`);
  return game;
}

export const RUN_CONFIG_ENV = 'COLLECTOR_RUN_CONFIG';

/** Settings the panel stores per game. `leagues` is merged by league, the rest replace. */
const GAME_KEYS = [
  'league',
  'depth',
  'ladderPageSize',
  'maxRunMillis',
  'maxWaitMillis',
  'maxAttempts',
  'workerCount',
  'earlyStopQuorum',
  'collectCooldownMinutes',
  'abortCooldownHours',
  'maxTransformAttempts',
] as const;

/** Settings that apply to the bucket, and so to every game in it. */
const SHARED_KEYS = ['retentionBudgetBytes'] as const;

export const panelConfigKey = (scope: GameId | 'shared'): string => `config/${scope}.json`;

/** What the panel writes. `revision` counts saves. */
interface PanelDocument {
  revision?: unknown;
  values?: unknown;
}

export interface ResolvedConfig {
  config: CollectorConfig;
  /** The panel revisions used; 0 = the panel has never saved that object. */
  revisions: { game: number; shared: number };
}

function readDocument(
  doc: PanelDocument | undefined,
  key: string,
  allowed: readonly string[],
): { values: Record<string, unknown>; revision: number } {
  if (doc === undefined) return { values: {}, revision: 0 };
  const { values, revision } = doc;
  if (typeof values !== 'object' || values === null || Array.isArray(values)) {
    throw new Error(`${key}: "values" must be an object`);
  }
  const picked: Record<string, unknown> = {};
  for (const name of allowed) {
    const value = (values as Record<string, unknown>)[name];
    if (value === undefined) continue;
    // parseConfig checks the range; whole numbers are only guaranteed for env overrides.
    if (typeof value === 'number' && !Number.isInteger(value)) {
      throw new Error(`${key}: ${name} must be a whole number`);
    }
    picked[name] = value;
  }
  return { values: picked, revision: typeof revision === 'number' ? revision : 0 };
}

/**
 * Resolve the configuration of a run. A panel object that is present but unreadable fails the run:
 * collecting with settings the operator did not choose is worse than not collecting, and a failed
 * run is visible.
 */
export async function resolveRunConfig(
  store: ObjectStore,
  env: ConfigEnv = process.env,
  base: CollectorConfig = loadGameConfig(gameOf(env), env),
): Promise<ResolvedConfig> {
  const handed = env[RUN_CONFIG_ENV];
  if (handed !== undefined) {
    // Set but empty means the hand-off broke. Resolving again could give this job a different
    // worker count than its siblings, so it stops here.
    if (handed.trim() === '') throw new Error(`${RUN_CONFIG_ENV} is empty`);
    return parseHandedConfig(handed);
  }

  const gameKey = panelConfigKey(gameOf(env));
  const sharedKey = panelConfigKey('shared');
  const [gameDoc, sharedDoc] = await Promise.all([
    getJson<PanelDocument>(store, gameKey),
    getJson<PanelDocument>(store, sharedKey),
  ]);
  const game = readDocument(gameDoc, gameKey, [...GAME_KEYS, 'leagues']);
  const shared = readDocument(sharedDoc, sharedKey, SHARED_KEYS);

  const { leagues: panelLeagues, ...gameValues } = game.values;
  const leagues = {
    ...base.leagues,
    ...(panelLeagues === undefined ? {} : parseLeagues(panelLeagues)),
  };
  const config = parseConfig(
    { ...base, ...gameValues, ...shared.values },
    {
      COLLECTOR_LEAGUE: env['COLLECTOR_INPUT_LEAGUE'],
      COLLECTOR_DEPTH: env['COLLECTOR_INPUT_DEPTH'],
    },
    leagues,
  );
  return { config, revisions: { game: game.revision, shared: shared.revision } };
}

/** One line of JSON for `COLLECTOR_RUN_CONFIG`. */
export function serializeRunConfig(resolved: ResolvedConfig): string {
  return JSON.stringify(resolved);
}

function parseHandedConfig(text: string): ResolvedConfig {
  const parsed = JSON.parse(text) as ResolvedConfig;
  // An empty env: the values were final when `coordinate` wrote them.
  return { ...parsed, config: parseConfig(parsed.config, {}, parsed.config.leagues) };
}
