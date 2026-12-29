#!/usr/bin/env tsx
/**
 * Collector CLI. One entry point, one subcommand per workflow job, wired from
 * the environment and the checked-in config files:
 *
 *   build-roster — the build-roster workflow (every 30 min): one atomic ladder
 *                capture merged into the per-league roster (the growing
 *                character database). The ONLY step that reads the GGG ladder.
 *   create-snapshot — the new-snapshot workflow (dispatched by build-roster
 *                after each roster build): idle-gated — seed the new snapshot's
 *                state file (every character pending) from the CURRENT roster,
 *                but only when no snapshot is live; otherwise a clean no-op.
 *                Request-free — no ladder capture here.
 *                COLLECTOR_RESET_ABORTED=true clears aborted checkpoints first;
 *                COLLECTOR_FORCE_CREATE=true (operator dispatch) closes the
 *                live snapshot (uncollected marked `skipped`, published with
 *                what it has) and seeds a fresh one immediately.
 *   snapshot-idle — request-free check the build-roster workflow runs to decide
 *                whether to dispatch a new-snapshot fire (`idle` output).
 *   coordinate — the collect workflow's request-free check: report whether the
 *                newest snapshot still has uncollected characters
 *                (`has_work` / `workers` outputs). Resumes an in-flight league
 *                first (a dispatch-created league is never stranded).
 *   work       — one parallel worker (WORKER_INDEX from the job matrix):
 *                resolves the pending characters that slot owns this run. Exits 0
 *                on resumable stops (budget / rate-limit) — the next fire
 *                continues.
 *   finalize   — merge the worker result files into the state file, publish the
 *                collected-so-far data as an incomplete snapshot (or the final
 *                immutable snapshot once every character resolves).
 *   retention  — runs after finalize in its own job: usage accounting,
 *                orphaned-raw sweep, and moving the detail of completed
 *                snapshots to the archive repo.
 *   leagues-status — the refresh-leagues workflow, after a successful refresh:
 *                record when it happened (status/<game>/leagues.json).
 *   economy    — the ECONOMY POE.NINJA workflows (hourly): cache every
 *                documented poe.ninja economy category into one file per
 *                league at economy/<league>.json. Talks to poe.ninja only —
 *                never GGG — and needs no collector config beyond the contact
 *                email for the User-Agent.
 *   trade-lists — the POE2 TRADE LISTS workflow (6-hourly, PoE2 only): store the
 *                trade site's lists of filters and stats unchanged. Two
 *                requests, no retry; written only if both answers are good.
 *   crafting-data — the CRAFTING DATA workflows (both games): build the planner's
 *                bases, mod pools and icons from public files and publish them
 *                below planner/. No GGG request.
 *   mod-weights — the POE2 MOD WEIGHTS workflow (by hand, PoE2 only): join Craft of
 *                Exile's estimated weights to the catalog and publish them as one file.
 *   price-checks — the POE2 PRICE CHECKS workflow (PoE2 only): work through the
 *                queue of items to price on the trade site.
 *   price-engine-check, price-engine-publish — the POE2 PRICE ENGINE workflow
 *                (PoE2 only): is there a new Exiled Exchange 2 to build, and
 *                store the file that was built.
 *
 * COLLECTOR_GAME picks the game (default poe1). PoE2 has only the commands in
 * POE2_COMMANDS; its data lives below `poe2/`.
 *
 * All GGG/R2 access is injected (systemClock, real-fetch HttpClient, S3
 * ObjectStore from R2_* env). The contact email is required (hard rule #1):
 * buildUserAgent throws without COLLECTOR_CONTACT_EMAIL — intended, so a
 * misconfigured workflow fails loudly instead of shipping an anonymous UA.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildUserAgent } from './config.js';
import { treeVersionFor, type CollectorConfig } from './config-file.js';
import { selectCollectLeague } from './select-league.js';
import { systemClock } from './rate-limit/clock.js';
import { DEFAULT_LIMITER_CONFIG, RateLimiter } from './rate-limit/limiter.js';
import { CheckpointStore } from './checkpoint/store.js';
import { S3ObjectStore } from './checkpoint/s3-store.js';
import { prefixedStore, type ObjectStore } from './checkpoint/object-store.js';
import { gamePrefix, type GameId } from '@classolek/shared';
import { createFetchHttpClient } from './http/fetch-client.js';
import { discoverPublicIp } from './http/public-ip.js';
import { LegacyCharacterSource, LegacyLadderSource } from './sources/legacy.js';
import { Poe2LadderSource } from './sources/poe2-website.js';
import type { HttpClient, LadderSource } from './sources/types.js';
import { Coordinator } from './run/coordinator.js';
import { RosterBuilder } from './run/build-roster.js';
import { SnapshotCreator, liveSnapshots } from './run/create-snapshot.js';
import { Worker } from './run/worker.js';
import { Finalizer } from './run/finalize.js';
import { CachedTreeSource } from './transform/tree-source.js';
import { HttpTreeOrigin } from './transform/tree-origin.js';
import { GitHubArchiveStore } from './archive/github-archive-store.js';
import { runRetention } from './retention/retention.js';
import { EconomyCollector, fetchTrackedLeagues } from './economy/poe-ninja.js';
import { fetchEconomyLeagues, restrictToTracked } from './economy/leagues-source.js';
import { collectTradeLists } from './trade/trade-lists.js';
import { buildCraftingData } from './crafting/crafting-data.js';
import { buildModWeights } from './crafting/mod-weights.js';
import {
  isEngineCurrent,
  publishEngine,
  tradeDataForBuild,
  versionOf,
} from './price-check/engine-release.js';
import { runPriceChecks } from './price-check/price-checks.js';
import { PublicError, withPublicErrors } from './price-check/public-error.js';
import { createWeb } from './crafting/web.js';
import { resetAbortedCheckpoints, shouldResetAborted } from './reset-aborted.js';
import {
  gameOf,
  resolveRunConfig,
  serializeRunConfig,
  type ResolvedConfig,
} from './ops/panel-config.js';
import {
  writeActiveConfig,
  writeCraftingDataFailure,
  writeCraftingDataStatus,
  writeEconomyStatus,
  writeLeaguesStatus,
  writeModWeightsFailure,
  writeModWeightsStatus,
  writePriceChecksStatus,
  writePriceEngineStatus,
  writeRosterStatus,
  writeSnapshotStatus,
  writeStorageStatus,
  writeTradeListsStatus,
  type StatusContext,
} from './ops/status.js';
import {
  buildExitCode,
  coordinateExitCode,
  createExitCode,
  economyExitCode,
  emitSummary,
  finalizeExitCode,
  priceChecksExitCode,
  renderBuildSummary,
  renderCoordinateSummary,
  renderCraftingDataSummary,
  renderCreateSummary,
  renderEconomySummary,
  renderFinalizeSummary,
  renderModWeightsSummary,
  renderPriceChecksSummary,
  renderPriceEngineCheck,
  renderRetentionSummary,
  renderSnapshotIdleSummary,
  renderTradeListsSummary,
  renderWorkerSummary,
  retentionExitCode,
} from './run-summary.js';

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new PublicError(`${name} is required`);
  return value;
}

function makeObjectStore(): ObjectStore {
  return new S3ObjectStore({
    bucket: requireEnv('R2_BUCKET'),
    endpoint: requireEnv('R2_ENDPOINT'),
    accessKeyId: requireEnv('R2_ACCESS_KEY_ID'),
    secretAccessKey: requireEnv('R2_SECRET_ACCESS_KEY'),
  });
}

/** What a command works on. */
interface Run {
  game: GameId;
  /** The game's own data. */
  store: ObjectStore;
  /** The whole bucket, for `config/` and `status/`. */
  bucket: ObjectStore;
}

function statusContext({ bucket, game }: Run): StatusContext {
  return {
    store: bucket,
    game,
    now: () => systemClock.now(),
    runId: process.env['GITHUB_RUN_ID']?.trim() ?? '',
    log: (message) => console.log(`[status] ${message}`),
  };
}

function makeFinalizerFactory(
  config: CollectorConfig,
  store: ObjectStore,
  checkpointStore: CheckpointStore,
): (league: string) => Finalizer {
  const treeSource = new CachedTreeSource(
    store,
    new HttpTreeOrigin(createFetchHttpClient(), {
      treeUrl: config.treeUrl,
      userAgent: buildUserAgent(),
    }),
  );
  return (league) =>
    new Finalizer(
      {
        league,
        paceFileTtlHours: config.paceFileTtlHours,
        treeVersion: treeVersionFor(config.leagues, league),
        maxTransformAttempts: config.maxTransformAttempts,
      },
      {
        clock: systemClock,
        objectStore: store,
        checkpointStore,
        treeSource,
        log: (message) => console.log(`[finalize] ${message}`),
      },
    );
}

function ladderSourceFor(game: GameId, http: HttpClient): LadderSource {
  const config = { userAgent: buildUserAgent() };
  return game === 'poe1'
    ? new LegacyLadderSource(http, config)
    : new Poe2LadderSource(http, config);
}

async function buildRoster(
  config: CollectorConfig,
  run: Run,
  resolved: ResolvedConfig,
): Promise<number> {
  const { game, store } = run;
  const http = createFetchHttpClient();
  const limiter = new RateLimiter(systemClock, DEFAULT_LIMITER_CONFIG);
  const builder = new RosterBuilder(config, {
    clock: systemClock,
    ladderSource: ladderSourceFor(game, http),
    objectStore: store,
    limiter,
    publicIp: await discoverPublicIp(),
    log: (message) => console.log(`[build] ${message}`),
  });

  const summary = await builder.runOnce();
  emitSummary(renderBuildSummary(summary, limiter.toMemory()));
  await writeRosterStatus(statusContext(run), config.league, summary);
  // PoE1's `coordinate` reports the settings in use. PoE2 has no snapshot run that could.
  if (game === 'poe2') await writeActiveConfig(statusContext(run), resolved);
  return buildExitCode(summary);
}

async function createSnapshot(config: CollectorConfig, { store }: Run): Promise<number> {
  const checkpointStore = new CheckpointStore(store);
  if (shouldResetAborted(process.env['COLLECTOR_RESET_ABORTED'])) {
    const cleared = await resetAbortedCheckpoints(checkpointStore);
    console.log(JSON.stringify({ kind: 'reset_aborted', cleared }));
  }
  // Request-free: seeds from the roster build-roster maintains — no GGG access,
  // no rate limiter, no public-IP discovery.
  const creator = new SnapshotCreator(config, {
    clock: systemClock,
    checkpointStore,
    objectStore: store,
    finalizerFor: makeFinalizerFactory(config, store, checkpointStore),
    // Dispatch fires bypass the cadence guards; scheduled fires respect them.
    force: process.env['COLLECTOR_FORCE_CREATE'] === 'true',
    log: (message) => console.log(`[create] ${message}`),
  });

  const summary = await creator.runOnce();
  emitSummary(renderCreateSummary(summary));
  return createExitCode();
}

/**
 * Request-free pre-check for the build-roster workflow: report whether any
 * snapshot is still live (collecting/transforming, any league) so the workflow
 * only dispatches a new-snapshot fire that would actually seed. The check is
 * advisory — the creator re-checks under the concurrency group — but it keeps
 * pointless new-snapshot runs from occupying the group's single pending slot.
 */
async function snapshotIdle(_config: CollectorConfig, { store }: Run): Promise<number> {
  const checkpointStore = new CheckpointStore(store);
  const live = liveSnapshots(await checkpointStore.listAll());
  emitSummary(
    renderSnapshotIdleSummary({
      idle: live.length === 0,
      live: live.map((m) => ({ league: m.league, snapshotId: m.snapshotId, phase: m.phase })),
    }),
  );
  return 0;
}

async function coordinate(
  config: CollectorConfig,
  run: Run,
  resolved: ResolvedConfig,
): Promise<number> {
  const { store } = run;
  const checkpointStore = new CheckpointStore(store);
  const league = await selectCollectLeague(checkpointStore, config.league);
  const coordinator = new Coordinator(
    {
      league,
      workerCount: config.workerCount,
      maxWaitMillis: config.maxWaitMillis,
      collectCooldownMillis: config.collectCooldownMinutes * 60_000,
    },
    {
      checkpointStore,
      objectStore: store,
      clock: systemClock,
      log: (message) => console.log(`[coordinate] ${message}`),
    },
  );

  const summary = await coordinator.runOnce();
  emitSummary(renderCoordinateSummary(summary, serializeRunConfig(resolved)));
  await writeActiveConfig(statusContext(run), resolved);
  return coordinateExitCode();
}

async function work(config: CollectorConfig, { store }: Run): Promise<number> {
  const userAgent = buildUserAgent();
  const http = createFetchHttpClient();
  const checkpointStore = new CheckpointStore(store);
  const league = await selectCollectLeague(checkpointStore, config.league);
  const workerIndex = Number.parseInt(requireEnv('WORKER_INDEX'), 10);
  if (!Number.isInteger(workerIndex) || workerIndex < 0 || workerIndex >= config.workerCount) {
    throw new Error(`WORKER_INDEX must be in [0, ${config.workerCount}): got ${workerIndex}`);
  }
  const limiter = new RateLimiter(systemClock, DEFAULT_LIMITER_CONFIG);
  // Scope the restored pace state to this runner's IP: GGG enforces the
  // windows per IP and every hosted runner gets a fresh one, so a stale spend
  // must not self-throttle this run (penalties still carry — see adoptIp).
  const publicIp = await discoverPublicIp();
  const worker = new Worker(
    {
      league,
      workerIndex,
      workerCount: config.workerCount,
      maxRunMillis: config.maxRunMillis,
      maxWaitMillis: config.maxWaitMillis,
      maxAttempts: config.maxAttempts,
      // GITHUB_RUN_ID scopes the early-stop done markers to one workflow fire
      // (all matrix jobs of a fire share it). Absent (local run) → inert.
      runId: process.env['GITHUB_RUN_ID']?.trim() ?? '',
      earlyStopQuorum: config.earlyStopQuorum,
    },
    {
      clock: systemClock,
      characterSource: new LegacyCharacterSource(http, { userAgent }),
      checkpointStore,
      objectStore: store,
      limiter,
      publicIp,
      log: (message) => console.log(`[work w${workerIndex}] ${message}`),
    },
  );

  const summary = await worker.runOnce();
  emitSummary(renderWorkerSummary(summary, limiter.toMemory()));
  // Workers never fail the workflow for resumable stops: budget and rate-limit
  // stops are normal, and finalize/next runs pick the remaining characters up.
  return 0;
}

async function finalize(config: CollectorConfig, run: Run): Promise<number> {
  const { store } = run;
  const checkpointStore = new CheckpointStore(store);
  // Resolved for the league actually being finalized (which may be an
  // in-flight league, not config.league); unmapped league → loud failure.
  const league = await selectCollectLeague(checkpointStore, config.league);
  const finalizer = makeFinalizerFactory(config, store, checkpointStore)(league);

  const summary = await finalizer.runOnce();
  emitSummary(renderFinalizeSummary(summary));
  await writeSnapshotStatus(statusContext(run), await checkpointStore.load(league));
  return finalizeExitCode(summary);
}

async function retention(config: CollectorConfig, run: Run): Promise<number> {
  const { store } = run;
  const summary = await runRetention(
    { budgetBytes: config.retentionBudgetBytes },
    {
      clock: systemClock,
      objectStore: store,
      checkpointStore: new CheckpointStore(store),
      ...(config.archiveEnabled
        ? {
            archive: {
              store: new GitHubArchiveStore({
                // Not in the configuration: `coordinate` hands that on as a job output, and GitHub
                // drops an output that contains a secret.
                repo: requireEnv('COLLECTOR_ARCHIVE_REPO'),
                token: requireEnv('ARCHIVE_WRITE_TOKEN'),
              }),
              maxPerRun: config.archiveMaxPerRun,
              log: (message: string) => console.log(`[archive] ${message}`),
            },
          }
        : {}),
    },
  );
  emitSummary(renderRetentionSummary(summary));
  await writeStorageStatus(statusContext(run), summary);
  return retentionExitCode(summary);
}

async function leaguesStatus(run: Run): Promise<number> {
  await writeLeaguesStatus(statusContext(run));
  return 0;
}

/** poe.ninja lists exactly the PoE2 leagues it has, so no second source narrows them. */
async function economyLeagues(game: GameId, userAgent: string): Promise<string[]> {
  const http = createFetchHttpClient();
  const tracked = await fetchTrackedLeagues({ userAgent, game }, { http });
  console.log(`[economy] tracked by poe.ninja: ${JSON.stringify(tracked)}`);
  if (game === 'poe2') return tracked;

  // Which leagues to cache is derived from the Supabase leagues endpoint
  // (active temporary leagues + Standard) rather than hardcoded; a failure to
  // resolve it fails the run loudly so the alert job fires.
  const selected = await fetchEconomyLeagues(process.env, {
    http,
    now: () => systemClock.now(),
  });
  console.log(`[economy] leagues from endpoint: ${JSON.stringify(selected)}`);

  // ...then narrowed to what poe.ninja tracks. The table lists every variant of
  // a challenge league (SSF, Ruthless, …) and poe.ninja carries none of them —
  // it answers 200-with-empty for an untracked league, so asking would burn a
  // full category pass per variant to cache nothing.
  const leagues = restrictToTracked(selected, tracked);
  console.log(`[economy] caching: ${JSON.stringify(leagues)}`);

  // An empty intersection means the two sources disagree completely (a renamed
  // league, a broken index). Caching nothing is not a valid outcome — fail so
  // the alert job fires and the last good files stay untouched.
  if (leagues.length === 0) {
    throw new Error(
      `No economy leagues to cache: none of ${JSON.stringify(selected)} are tracked by poe.ninja ` +
        `(${JSON.stringify(tracked)}).`,
    );
  }
  return leagues;
}

async function economy(run: Run): Promise<number> {
  const { game, store } = run;
  const userAgent = buildUserAgent();
  const leagues = await economyLeagues(game, userAgent);
  const collector = new EconomyCollector(
    { userAgent, game, leagues },
    {
      clock: systemClock,
      http: createFetchHttpClient(),
      objectStore: store,
      log: (message) => console.log(`[economy] ${message}`),
    },
  );

  const summary = await collector.runOnce();
  emitSummary(renderEconomySummary(summary));
  await writeEconomyStatus(statusContext(run), summary);
  return economyExitCode(summary);
}

async function tradeLists(run: Run): Promise<number> {
  const summary = await collectTradeLists(
    {
      game: run.game,
      scheduled: process.env['GITHUB_EVENT_NAME'] === 'schedule',
      userAgent: buildUserAgent(),
    },
    {
      clock: systemClock,
      http: createFetchHttpClient(),
      store: run.store,
      bucket: run.bucket,
      log: (message) => console.log(`[trade] ${message}`),
    },
  );
  emitSummary(renderTradeListsSummary(summary));
  await writeTradeListsStatus(statusContext(run), summary);
  return 0;
}

async function craftingData(run: Run): Promise<number> {
  try {
    const summary = await buildCraftingData(run.game, {
      clock: systemClock,
      web: createWeb(buildUserAgent(), systemClock),
      store: run.store,
      log: (message) => console.log(`[crafting] ${message}`),
    });
    emitSummary(renderCraftingDataSummary(run.game, summary));
    await writeCraftingDataStatus(statusContext(run), summary);
    return 0;
  } catch (err) {
    await writeCraftingDataFailure(statusContext(run), err);
    throw err;
  }
}

/** Its log is public and the data is somebody else's, so it prints only counts and versions. */
const modWeights = (run: Run): Promise<number> =>
  withPublicErrors(async () => {
    try {
      const summary = await buildModWeights(
        {
          userAgent: buildUserAgent(),
          acceptChanges: process.env['MOD_WEIGHTS_ACCEPT_CHANGES'] === 'true',
        },
        {
          clock: systemClock,
          http: createFetchHttpClient(),
          web: createWeb(buildUserAgent(), systemClock),
          store: run.store,
          log: (message) => console.log(`[mod-weights] ${message}`),
        },
      );
      emitSummary(renderModWeightsSummary(summary));
      await writeModWeightsStatus(statusContext(run), summary);
      return 0;
    } catch (err) {
      await writeModWeightsFailure(statusContext(run), err);
      throw err;
    }
  });

/** Its log is public: see `price-check/price-checks.ts`. */
const priceChecks = (run: Run): Promise<number> =>
  withPublicErrors(async () => {
    const summary = await runPriceChecks(
      { userAgent: buildUserAgent() },
      {
        clock: systemClock,
        http: createFetchHttpClient(),
        store: run.store,
        log: (message) => console.log(`[price-check] ${message}`),
      },
    );
    emitSummary(renderPriceChecksSummary(summary));
    await writePriceChecksStatus(statusContext(run), summary);
    return priceChecksExitCode(summary);
  });

const priceEngineCheck = (run: Run): Promise<number> =>
  withPublicErrors(async () => {
    const tag = requireEnv('EE2_TAG');
    const current = await isEngineCurrent(tag, run);
    if (current) {
      await writePriceEngineStatus(statusContext(run), versionOf(tag));
    } else {
      const { items, stats } = await tradeDataForBuild(
        { userAgent: buildUserAgent() },
        { store: run.store, http: createFetchHttpClient() },
      );
      const folder = requireEnv('TRADE_DATA_DIR');
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'items.json'), items);
      await writeFile(join(folder, 'stats.json'), stats);
    }
    emitSummary(renderPriceEngineCheck(tag, !current));
    return 0;
  });

const priceEnginePublish = (run: Run): Promise<number> =>
  withPublicErrors(async () => {
    // Read as data. Only `price-check/engine.ts` runs it.
    const file = await readFile(requireEnv('ENGINE_FILE'));
    const { version, sha256 } = await publishEngine(requireEnv('EE2_TAG'), file, {
      store: run.store,
      clock: systemClock,
    });
    console.log(`[price-engine] published ${version}, sha256 ${sha256}`);
    await writePriceEngineStatus(statusContext(run), version);
    return 0;
  });

type ConfiguredHandler = (
  config: CollectorConfig,
  run: Run,
  resolved: ResolvedConfig,
) => Promise<number>;

const HANDLERS: Record<string, ConfiguredHandler> = {
  'build-roster': buildRoster,
  'create-snapshot': createSnapshot,
  'snapshot-idle': snapshotIdle,
  coordinate,
  work,
  finalize,
  retention,
};

/** Steps that use no setting, so a bad one cannot stop them. */
const PLAIN_HANDLERS: Record<string, (run: Run) => Promise<number>> = {
  'crafting-data': craftingData,
  economy,
  'leagues-status': leaguesStatus,
  'mod-weights': modWeights,
  'price-checks': priceChecks,
  'price-engine-check': priceEngineCheck,
  'price-engine-publish': priceEnginePublish,
  'trade-lists': tradeLists,
};

const ONLY_POE2_COMMANDS: readonly string[] = [
  'mod-weights',
  'price-checks',
  'price-engine-check',
  'price-engine-publish',
  'trade-lists',
];

/** The other commands read characters from endpoints that answer with PoE1 data for PoE2 names. */
const POE2_COMMANDS: readonly string[] = [
  'build-roster',
  'crafting-data',
  'economy',
  'leagues-status',
  ...ONLY_POE2_COMMANDS,
];

async function main(): Promise<number> {
  const command = process.argv[2] ?? '';
  const game = gameOf(process.env);
  if (game === 'poe2' && !POE2_COMMANDS.includes(command)) {
    throw new Error(`"${command}" does not exist for PoE2`);
  }
  if (game !== 'poe2' && ONLY_POE2_COMMANDS.includes(command)) {
    throw new Error(`"${command}" exists for PoE2 only`);
  }
  const plain = PLAIN_HANDLERS[command];
  const handler = HANDLERS[command];
  if (!plain && !handler) {
    const known = [...Object.keys(HANDLERS), ...Object.keys(PLAIN_HANDLERS)].join(' | ');
    throw new Error(`unknown command "${command}" (expected ${known})`);
  }
  const bucket = makeObjectStore();
  const run: Run = { game, bucket, store: prefixedStore(bucket, gamePrefix(game)) };
  if (plain) return plain(run);
  const resolved = await resolveRunConfig(bucket);
  return handler!(resolved.config, run, resolved);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exitCode = 1;
  });
