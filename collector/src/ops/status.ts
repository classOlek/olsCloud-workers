/**
 * What each background worker last achieved, for the admin panel and for the stale
 * alerts of the external scheduler. Both judge a worker by the age of `at`.
 *
 * `at` moves only when a run produced something. A run that ended green but did nothing (the
 * collect cooldown, a wave in which every slot was rate limited) leaves it alone, so a worker that
 * keeps "succeeding" without results still goes stale.
 *
 * One writer per object: each is written by exactly one workflow step.
 *
 *   status/<game>/roster.json         build-roster
 *   status/<game>/snapshots.json      finalize
 *   status/<game>/economy.json        economy
 *   status/<game>/leagues.json        leagues-status (refresh-leagues workflow)
 *   status/<game>/active-config.json  coordinate
 *   status/<game>/crafting-data.json  crafting-data
 *   status/poe2/mod-weights.json      mod-weights
 *   status/poe2/trade-lists.json      trade-lists
 *   status/poe2/price-checks.json     price-checks
 *   status/poe2/price-engine.json     price-engine-check, or price-engine-publish in the same workflow
 *   status/shared/storage.json        retention (the archive job)
 *
 * Writing a status never fails a run: the data it describes is already stored.
 */
import type { GameId, SnapshotManifest } from '@classolek/shared';
import { getJson, putJson, type ObjectStore } from '../checkpoint/object-store.js';
import {
  CRAFTING_DATA_WORKER,
  CraftingStepError,
  type CraftingSummary,
} from '../crafting/crafting-data.js';
import { MOD_WEIGHTS_WORKER, type ModWeightsSummary } from '../crafting/mod-weights.js';
import { economyComplete, type EconomySummary } from '../economy/poe-ninja.js';
import { PRICE_ENGINE_WORKER } from '../price-check/engine-release.js';
import { publicReason } from '../price-check/public-error.js';
import { PRICE_CHECKS_WORKER, type PriceChecksSummary } from '../price-check/price-checks.js';
import type { RetentionSummary } from '../retention/retention.js';
import type { BuildSummary } from '../run/build-roster.js';
import { TRADE_LISTS_WORKER, type TradeListsSummary } from '../trade/trade-lists.js';
import type { ResolvedConfig } from './panel-config.js';

export const statusKey = (name: string, scope: GameId | 'shared'): string =>
  `status/${scope}/${name}.json`;

export interface StatusContext {
  /** The whole bucket: status keys name their game themselves. */
  store: ObjectStore;
  game: GameId;
  now: () => number;
  /** GITHUB_RUN_ID, or empty for a local run. */
  runId: string;
  log: (message: string) => void;
}

interface SnapshotStatus {
  at: string;
  runId: string;
  snapshotId: string;
  resolved: number;
  added: number;
}

async function write(
  ctx: StatusContext,
  key: string,
  build: (at: string) => Promise<object | undefined> | object | undefined,
): Promise<void> {
  try {
    const at = new Date(ctx.now()).toISOString();
    const body = await build(at);
    if (body === undefined) return;
    await putJson(ctx.store, key, { at, runId: ctx.runId, ...body }, true);
  } catch (err) {
    // Logs are public, and the message of a failed connection names the storage account.
    ctx.log(`${key} not written: ${publicReason(err)}`);
  }
}

export function writeRosterStatus(
  ctx: StatusContext,
  league: string,
  summary: BuildSummary,
): Promise<void> {
  return write(ctx, statusKey('roster', ctx.game), () =>
    summary.stopReason === 'built'
      ? {
          league,
          characters: summary.rosterSize,
          added: summary.rosterAdded,
          refreshed: summary.rosterRefreshed,
        }
      : undefined,
  );
}

/** `at` stays at the last run that resolved a character; the counts are always current. */
export function writeSnapshotStatus(
  ctx: StatusContext,
  manifest: SnapshotManifest | undefined,
): Promise<void> {
  const key = statusKey('snapshots', ctx.game);
  return write(ctx, key, async (now) => {
    if (!manifest) return undefined;
    const { ok, private: hidden, dead, skipped } = manifest.outcomes;
    const resolved = ok + hidden + dead + skipped;
    const before = await getJson<SnapshotStatus>(ctx.store, key);
    const same = before?.snapshotId === manifest.snapshotId;
    const added = resolved - (same ? before.resolved : 0);
    // A new snapshot nobody has collected from yet is not a result either.
    const progressed = added > 0;
    if (!progressed && before === undefined) return undefined;
    return {
      at: progressed ? now : before!.at,
      runId: progressed ? ctx.runId : before!.runId,
      checkedAt: now,
      league: manifest.league,
      snapshotId: manifest.snapshotId,
      phase: manifest.phase,
      total: manifest.totalCharacters,
      resolved,
      // Of the last run that added any, so the panel can show it between waves.
      added: progressed ? added : same ? before!.added : 0,
      ok,
      private: hidden,
      dead,
    };
  });
}

export function writeEconomyStatus(ctx: StatusContext, summary: EconomySummary): Promise<void> {
  return write(ctx, statusKey('economy', ctx.game), () => {
    if (!economyComplete(summary)) return undefined;
    return { leagues: summary.leagues.filter((l) => l.written).map((l) => l.league) };
  });
}

export function writeLeaguesStatus(ctx: StatusContext): Promise<void> {
  return write(ctx, statusKey('leagues', ctx.game), () => ({}));
}

/** A paused run is no result. */
export function writeTradeListsStatus(
  ctx: StatusContext,
  summary: TradeListsSummary,
): Promise<void> {
  return write(ctx, statusKey(TRADE_LISTS_WORKER, ctx.game), () =>
    summary.paused ? undefined : { filters: summary.filters, stats: summary.stats },
  );
}

/** Counts only. A run that finished no check is no result. */
export function writePriceChecksStatus(
  ctx: StatusContext,
  { done, failed, waiting }: PriceChecksSummary,
): Promise<void> {
  return write(ctx, statusKey(PRICE_CHECKS_WORKER, ctx.game), () =>
    done + failed === 0 ? undefined : { done, failed, waiting },
  );
}

/** A run that found nothing new counts too: the engine is current. */
export function writePriceEngineStatus(ctx: StatusContext, version: string): Promise<void> {
  return write(ctx, statusKey(PRICE_ENGINE_WORKER, ctx.game), () => ({ version }));
}

/** A run that found nothing new counts too: the published data is current. */
export function writeCraftingDataStatus(
  ctx: StatusContext,
  summary: CraftingSummary,
): Promise<void> {
  return write(ctx, statusKey(CRAFTING_DATA_WORKER, ctx.game), () => summary);
}

export function writeCraftingDataFailure(ctx: StatusContext, error: unknown): Promise<void> {
  return writeFailure(ctx, CRAFTING_DATA_WORKER, {
    step: error instanceof CraftingStepError ? error.step : null,
    error: error instanceof Error ? error.message : String(error),
  });
}

/** A run that found nothing new counts too: the published file is current. */
export function writeModWeightsStatus(
  ctx: StatusContext,
  summary: ModWeightsSummary,
): Promise<void> {
  return write(ctx, statusKey(MOD_WEIGHTS_WORKER, ctx.game), () => summary);
}

export function writeModWeightsFailure(ctx: StatusContext, error: unknown): Promise<void> {
  return writeFailure(ctx, MOD_WEIGHTS_WORKER, { error: publicReason(error) });
}

/** Adds the failure to what the last good run wrote. The next good run removes it. */
function writeFailure(ctx: StatusContext, worker: string, failure: object): Promise<void> {
  const key = statusKey(worker, ctx.game);
  return write(ctx, key, async (now) => {
    const before = await getJson<{ at: string; runId: string }>(ctx.store, key);
    return {
      // Undefined, so left out, until a run has worked.
      at: before?.at,
      runId: before?.runId,
      ...before,
      lastFailure: {
        at: now,
        runId: ctx.runId,
        ...failure,
      },
    };
  });
}

export function writeStorageStatus(ctx: StatusContext, summary: RetentionSummary): Promise<void> {
  return write(ctx, statusKey('storage', 'shared'), () => ({
    totalBytes: summary.totalBytes,
    budgetBytes: summary.budgetBytes,
  }));
}

/** The values the newest collect run is using, so the panel never has to guess a default. */
export function writeActiveConfig(ctx: StatusContext, resolved: ResolvedConfig): Promise<void> {
  return write(ctx, statusKey('active-config', ctx.game), () => ({
    revisions: resolved.revisions,
    values: resolved.config,
  }));
}
