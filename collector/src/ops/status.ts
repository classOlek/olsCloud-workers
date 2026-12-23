/**
 * What each background worker last achieved, for the dashboard's admin panel and for the stale
 * alerts in olsCloud-cron. Both judge a worker by the age of `at`.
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
 *   status/shared/storage.json        retention
 *
 * Writing a status never fails a run: the data it describes is already stored.
 */
import type { SnapshotManifest } from '@classolek/shared';
import { getJson, putJson, type ObjectStore } from '../checkpoint/object-store.js';
import type { CollectorConfig } from '../config-file.js';
import type { EconomySummary } from '../economy/poe-ninja.js';
import type { RetentionSummary } from '../retention/retention.js';
import type { BuildSummary } from '../run/build-roster.js';
import { GAME, type ResolvedConfig } from './panel-config.js';

export const statusKey = (name: string, scope: string = GAME): string =>
  `status/${scope}/${name}.json`;

export interface StatusContext {
  store: ObjectStore;
  now: () => number;
  /** GITHUB_RUN_ID, or empty for a local run. */
  runId: string;
  log: (message: string) => void;
}

interface SnapshotStatus {
  at: string;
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
    ctx.log(`${key} not written: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function writeRosterStatus(
  ctx: StatusContext,
  league: string,
  summary: BuildSummary,
): Promise<void> {
  return write(ctx, statusKey('roster'), () =>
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
  const key = statusKey('snapshots');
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
  return write(ctx, statusKey('economy'), () => {
    const complete = summary.leagues.length > 0 && summary.leagues.every((l) => l.written);
    return complete ? { leagues: summary.leagues.map((l) => l.league) } : undefined;
  });
}

export function writeLeaguesStatus(ctx: StatusContext): Promise<void> {
  return write(ctx, statusKey('leagues'), () => ({}));
}

export function writeStorageStatus(ctx: StatusContext, summary: RetentionSummary): Promise<void> {
  return write(ctx, statusKey('storage', 'shared'), () => ({
    totalBytes: summary.totalBytes,
    budgetBytes: summary.budgetBytes,
  }));
}

/** The values the newest collect run is using, so the panel never has to guess a default. */
export function writeActiveConfig(ctx: StatusContext, resolved: ResolvedConfig): Promise<void> {
  const {
    treeUrl: _treeUrl,
    paceFileTtlHours: _pace,
    ...values
  }: CollectorConfig = resolved.config;
  return write(ctx, statusKey('active-config'), () => ({
    revisions: resolved.revisions,
    values: resolved.config,
  }));
}
