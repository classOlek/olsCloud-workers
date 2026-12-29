/**
 * Builds what the crafting pages of the web app read: bases, mod pools, labels, trade ids and icons,
 * for both games, from public files. The consumers rely on the format.
 *
 * Two inputs come from the consumer and are optional: PoE1's trade stat list, because that site
 * refuses cloud servers, and the game's own mod table. Without them a
 * build goes on with less, and says so in its steps.
 *
 * A run in which nothing changed since the last build ends early. Everything is published under a
 * version made from its content, so a rebuild with the same result publishes nothing.
 */
import type { GameId } from '@classolek/shared';
import { getJson, putJson, type ObjectStore } from '../checkpoint/object-store.js';
import type { Clock } from '../rate-limit/clock.js';
import { countStats, TRADE_STATS_PATH } from '../trade/trade-lists.js';
import { compareWithGame, parseGameMods, type GameComparison, type GameMods } from './game-mods.js';
import { buildIcons } from './icons.js';
import {
  PLANNER_PREFIX,
  publishVersion,
  readPointer,
  sha256,
  versionKey,
  versionOf,
  type Pointer,
} from './planner-store.js';
import {
  distillNotables,
  fossilsCatalog,
  labelsCatalog,
  type PassiveTree,
} from './poe1-catalogs.js';
import { buildPoe1Tree, countLines, type ModTree } from './poe1-tree.js';
import { buildPoe2Bases, poe2Index, type Poe2Base, type Poe2Index } from './poe2-catalog.js';
import type {
  RepoeBaseItems,
  RepoeClusterJewels,
  RepoeFossils,
  RepoeMods,
  RepoeModsByBase,
  RepoeTranslation,
  RepoeUniques,
} from './repoe.js';
import { loadSources, POE1_SOURCES, POE2_SOURCES, REPOE_URL, sourceEtags } from './sources.js';
import type { TradeStats } from './trade-ids.js';
import { isSameFile, type Web } from './web.js';

/** Names the status file and the workflow's worker type. */
export const CRAFTING_DATA_WORKER = 'crafting-data';

/** Raise it when a change of this code changes what it builds, or the next run is skipped. */
const BUILDER_VERSION = 5;

/** Less than this share of the current version looks like a broken source, not like a patch. */
const MIN_SHARE = 0.8;

const STATE_KEY = `${PLANNER_PREFIX}build-state.json`;
const inputKey = (file: string): string => `${PLANNER_PREFIX}inputs/${file}`;
const solverKey = (file: string): string => `${PLANNER_PREFIX}solver-catalogs/${file}`;

export interface CraftingStep {
  id: 'mods' | 'notables' | 'trade-stats' | 'solver-lists' | 'game-mods' | 'icons';
  label: string;
  /** `stale`: older data was used, or the input predates the last patch. */
  state: 'ok' | 'failed' | 'stale' | 'missing';
  /** When the data was fetched or stored; null when there is none. */
  at: string | null;
  detail: string;
}

interface LineCounts {
  bases: number;
  modLines: number;
  tiers: number;
}

/** What a build is compared with before it is published. */
interface PublishedCounts extends LineCounts {
  /** Lines per pool, PoE2 only: most of a small one could go without the total falling much. */
  pools: Record<string, number>;
}

export interface CraftingReport {
  steps: CraftingStep[];
  counts: LineCounts & { groups: number; tradeMatched: number; icons: number };
  gameCheck:
    | (Pick<GameComparison, 'checked' | 'mismatched' | 'examples'> & {
        at: string | null;
        agentName: string;
      })
    | null;
}

export interface CraftingSummary extends CraftingReport {
  version: string;
  versionBuiltAt: string;
  /** A new version of the catalogs or of the icons was published. */
  changed: boolean;
}

interface BuildState {
  builder: number;
  sources: Record<string, string>;
  /** Hashes of the stored inputs; null for one that is missing. */
  inputs: Record<string, string | null>;
  catalogs: string;
  icons: string;
  report: CraftingReport;
}

export interface CraftingDeps {
  clock: Clock;
  web: Web;
  /** The game's own data. */
  store: ObjectStore;
  log: (message: string) => void;
}

/** Tells the status which step went wrong. */
export class CraftingStepError extends Error {
  constructor(
    readonly step: CraftingStep['id'],
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'CraftingStepError';
  }
}

async function inStep<T>(step: CraftingStep['id'], work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (err) {
    throw err instanceof CraftingStepError ? err : new CraftingStepError(step, err);
  }
}

/** What one game's build hands to the part that both games share. */
interface Build {
  /** The catalog files for a time of building. The version is made without it. */
  files: (builtAt: string) => Record<string, string>;
  counts: Omit<CraftingReport['counts'], 'icons'>;
  /** Lines per pool, where that is checked before publishing. */
  pools: Record<string, number>;
  usedMods: Set<string>;
  steps: CraftingStep[];
  source: { mods: RepoeMods; baseItems: RepoeBaseItems; uniques: RepoeUniques };
}

export async function buildCraftingData(
  game: GameId,
  deps: CraftingDeps,
): Promise<CraftingSummary> {
  const { store, clock, log } = deps;
  const now = new Date(clock.now()).toISOString();
  const catalogs = await readPointer(store, 'catalogs');
  const icons = await readPointer(store, 'icons');
  const inputs = await readInputs(game, catalogs, store);

  const files = game === 'poe1' ? POE1_SOURCES : POE2_SOURCES;
  const etags = await inStep('mods', () => sourceEtags(deps.web, game, files));
  const read = {
    builder: BUILDER_VERSION,
    sources: etags,
    inputs: Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.hash])),
  };
  const last = await getJson<BuildState>(store, STATE_KEY);
  if (last && catalogs && icons && isSameBuild(last, read, catalogs, icons)) {
    log(`nothing changed since version ${catalogs.version}`);
    return {
      ...last.report,
      version: catalogs.version,
      versionBuiltAt: catalogs.builtAt,
      changed: false,
    };
  }

  const gameMods = parseDump(game, inputs['game-mods'], log);
  const build =
    game === 'poe1'
      ? await buildPoe1(deps, etags, inputs, gameMods.dump, now)
      : await buildPoe2(deps, etags, inputs, gameMods.dump, now);
  const catalogsNow = await inStep('mods', async () => {
    refuseShrunken(
      { ...build.counts, pools: build.pools },
      await currentCounts(game, store, catalogs, log),
      game,
    );
    return publishIfNew('catalogs', catalogs, build.files, now, deps);
  });

  const iconBuild = await inStep('icons', () => buildIcons(game, build.source, icons, deps));
  const iconsNow = await inStep('icons', () => {
    const text = JSON.stringify(iconBuild.index);
    return publishIfNew('icons', icons, () => ({ 'index.json': text }), now, deps);
  });

  const comparison =
    gameMods.dump && compareWithGame(build.usedMods, build.source.mods, gameMods.dump);
  const report: CraftingReport = {
    steps: [
      ...build.steps,
      gameModsStep(inputs['game-mods'], gameMods.error, comparison),
      {
        id: 'icons',
        label: 'Icons (RePoE)',
        state: 'ok',
        at: now,
        detail:
          `${count(iconBuild.files)} images, ${count(iconBuild.downloaded)} new, ` +
          `${count(iconBuild.carriedOver)} entries only in the earlier set, ` +
          `${count(iconBuild.missing)} without an image at the source`,
      },
    ],
    counts: { ...build.counts, icons: iconBuild.files },
    gameCheck: comparison
      ? {
          at: inputs['game-mods'].at,
          agentName: inputs['game-mods'].agentName,
          checked: comparison.checked,
          mismatched: comparison.mismatched,
          examples: comparison.examples,
        }
      : null,
  };
  const state: BuildState = {
    ...read,
    catalogs: catalogsNow.version,
    icons: iconsNow.version,
    report,
  };
  // Last: after a run that stopped earlier, the next one must not take this build for done.
  await putJson(store, STATE_KEY, state, true);
  return {
    ...report,
    version: catalogsNow.version,
    versionBuiltAt: catalogsNow.builtAt,
    changed: catalogsNow !== catalogs || iconsNow !== icons,
  };
}

function isSameBuild(
  last: BuildState,
  read: Pick<BuildState, 'builder' | 'sources' | 'inputs'>,
  catalogs: Pointer,
  icons: Pointer,
): boolean {
  const names = Object.keys(read.sources);
  return (
    last.builder === read.builder &&
    JSON.stringify(last.inputs) === JSON.stringify(read.inputs) &&
    names.length === Object.keys(last.sources).length &&
    names.every((name) => isSameFile(last.sources[name] ?? '', read.sources[name]!)) &&
    last.catalogs === catalogs.version &&
    last.icons === icons.version
  );
}

async function publishIfNew(
  area: 'catalogs' | 'icons',
  current: Pointer | undefined,
  files: (builtAt: string) => Record<string, string>,
  now: string,
  { store, log }: CraftingDeps,
): Promise<Pointer> {
  const version = versionOf(files(''));
  if (current?.version === version) {
    log(`${area}: still version ${version}`);
    return current;
  }
  const next: Pointer = { version, builtAt: now, ...(area === 'icons' ? { layout: 2 } : {}) };
  await publishVersion(store, area, current, next, files(now));
  log(`${area}: published version ${version} (before: ${current?.version ?? 'none'})`);
  return next;
}

// ---- Inputs --------------------------------------------------------------------------------------

type InputName = 'trade-stats' | 'game-mods' | 'harvest' | 'currencies';

interface Input {
  bytes: Uint8Array | undefined;
  hash: string | null;
  /** From the note the consumer stored with it. */
  at: string | null;
  agentName: string;
  /** Taken from the current version, because nobody stored the input itself. */
  fromVersion: string | undefined;
}
type Inputs = Record<InputName, Input>;

async function readInputs(
  game: GameId,
  current: Pointer | undefined,
  store: ObjectStore,
): Promise<Inputs> {
  const read = async (key: string, inCurrentVersion?: string): Promise<Input> => {
    let bytes = await store.get(key);
    let fromVersion: string | undefined;
    if (!bytes && inCurrentVersion !== undefined && current) {
      bytes = await store.get(versionKey('catalogs', current.version, inCurrentVersion));
      if (bytes) fromVersion = current.version;
    }
    const hash = bytes ? sha256(bytes) : null;
    return { bytes, hash, at: null, agentName: '', fromVersion };
  };
  const fromConsumer = async (file: string, inCurrentVersion?: string): Promise<Input> => {
    const input = await read(inputKey(file), inCurrentVersion);
    if (!input.bytes || input.fromVersion !== undefined) return input;
    const metaKey = inputKey(file.replace(/\.json(\.gz)?$/, '.meta.json'));
    const meta = await getJson<{ at?: string; agentName?: string }>(store, metaKey);
    return { ...input, at: meta?.at ?? null, agentName: meta?.agentName ?? '' };
  };
  const none: Input = {
    bytes: undefined,
    hash: null,
    at: null,
    agentName: '',
    fromVersion: undefined,
  };
  const poe1 = game === 'poe1';
  return {
    'trade-stats': poe1
      ? await fromConsumer('trade-stats.json', 'trade_stats.json')
      : await read(TRADE_STATS_PATH),
    'game-mods': await fromConsumer('game-mods.json.gz'),
    harvest: poe1 ? await read(solverKey('harvest.json'), 'harvest.json') : none,
    currencies: poe1 ? await read(solverKey('currencies.json'), 'currencies.json') : none,
  };
}

/** A build never waits for the dump, so a bad one is reported and left out. */
function parseDump(
  game: GameId,
  input: Input,
  log: (message: string) => void,
): { dump: GameMods | undefined; error: string | undefined } {
  if (!input.bytes) return { dump: undefined, error: undefined };
  try {
    return { dump: parseGameMods(input.bytes, game), error: undefined };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log(`the game's mod table is not used: ${error}`);
    return { dump: undefined, error };
  }
}

function gameModsStep(
  input: Input,
  error: string | undefined,
  comparison: GameComparison | undefined,
): CraftingStep {
  const step = { id: 'game-mods', label: 'Check against the game' } as const;
  if (error !== undefined) {
    return { ...step, state: 'failed', at: input.at, detail: `Not used: ${error}` };
  }
  if (!comparison) {
    const detail = 'No mod table of the game stored. Stat names follow the naming rule';
    return { ...step, state: 'missing', at: null, detail };
  }
  const { checked, mismatched, notInDump } = comparison;
  return {
    ...step,
    state: notInDump > 0 ? 'stale' : 'ok',
    at: input.at,
    detail:
      `${count(checked)} mods compared, ${count(mismatched)} differ` +
      (notInDump > 0
        ? `. ${count(notInDump)} are not in the table: it is older than the patch`
        : ''),
  };
}

function parseTradeStats(bytes: Uint8Array): { stats: TradeStats; entries: number } {
  const stats: unknown = JSON.parse(new TextDecoder().decode(bytes));
  return { entries: countStats(stats), stats: stats as TradeStats };
}

// ---- PoE1 ----------------------------------------------------------------------------------------

async function buildPoe1(
  deps: CraftingDeps,
  etags: Record<string, string>,
  inputs: Inputs,
  gameMods: GameMods | undefined,
  now: string,
): Promise<Build> {
  const tradeInput = inputs['trade-stats'];
  const trade = await inStep('trade-stats', () => {
    if (!tradeInput.bytes) throw new Error('nobody has stored the trade stat list yet');
    return { ...parseTradeStats(tradeInput.bytes), text: decode(tradeInput.bytes) };
  });
  const [harvest, currencies] = await inStep('solver-lists', () => [
    solverList(inputs.harvest, 'crafts'),
    solverList(inputs.currencies, 'currencies'),
  ]);

  const loaded = await inStep('mods', () =>
    loadSources(deps.web, 'poe1', POE1_SOURCES, etags as Record<keyof typeof POE1_SOURCES, string>),
  );
  const texts = (name: keyof typeof loaded): RepoeTranslation[] =>
    loaded[name] as RepoeTranslation[];
  const notables = await inStep('notables', () =>
    distillNotables(loaded.passiveTree as PassiveTree),
  );
  const source = {
    mods: loaded.mods as RepoeMods,
    baseItems: loaded.baseItems as RepoeBaseItems,
    uniques: loaded.uniques as RepoeUniques,
  };
  const { tree, fossils, labels } = await inStep('mods', () => {
    const built = buildPoe1Tree(
      {
        ...source,
        source: REPOE_URL,
        modsByBase: loaded.modsByBase as RepoeModsByBase,
        clusterJewels: loaded.clusterJewels as RepoeClusterJewels,
        translations: texts('translations'),
        specialTranslations: [
          ...texts('heistTexts'),
          ...texts('relicTexts'),
          ...texts('atlasTexts'),
          ...texts('leaguestoneTexts'),
        ],
        notables,
        tradeStats: trade.stats,
        gameMods,
      },
      '',
    );
    return {
      tree: built,
      fossils: JSON.stringify(fossilsCatalog(loaded.fossils as RepoeFossils)),
      labels: JSON.stringify(labelsCatalog(built)),
    };
  });

  const { usedMods, ...counts } = countLines(basesOfTree(tree));
  const solverVersion = inputs.harvest.fromVersion ?? inputs.currencies.fromVersion;
  return {
    source,
    usedMods,
    pools: {},
    counts: { ...counts, groups: tree.meta.groups.length },
    files: (builtAt) => ({
      'mod_tree.json': JSON.stringify({ ...tree, meta: { ...tree.meta, builtAt } }),
      'trade_stats.json': trade.text,
      'fossils.json': fossils,
      'harvest.json': harvest!,
      'currencies.json': currencies!,
      'labels.json': labels,
    }),
    steps: [
      modsStep(counts, now),
      {
        id: 'notables',
        label: "Cluster jewel notables (GGG's passive tree)",
        state: 'ok',
        at: now,
        detail: `${count(Object.keys(notables).length)} notables`,
      },
      {
        id: 'trade-stats',
        label: 'Trade stat ids',
        state: tradeInput.fromVersion === undefined ? 'ok' : 'stale',
        at: tradeInput.at,
        detail:
          `${count(trade.entries)} entries, ${count(counts.tradeMatched)} mod lines matched` +
          carriedNote(tradeInput.fromVersion),
      },
      {
        id: 'solver-lists',
        label: 'Harvest crafts and orbs (solver)',
        state: solverVersion === undefined ? 'ok' : 'stale',
        at: now,
        detail: `From the solver's own tables${carriedNote(solverVersion)}`,
      },
    ],
  };
}

const carriedNote = (version: string | undefined): string =>
  version === undefined ? '' : `. Taken over from version ${version}, nothing newer is stored`;

/** Published as it is; only checked for the list the planner needs. */
function solverList(input: Input, list: 'crafts' | 'currencies'): string {
  if (!input.bytes) throw new Error(`the solver's list of ${list} is not in R2`);
  const text = decode(input.bytes);
  const entries = (JSON.parse(text) as Record<string, unknown> | null)?.[list];
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`the solver's list of ${list} is empty`);
  }
  return text;
}

const basesOfTree = ({ tree }: ModTree): ModTree['tree'][string]['bases'] =>
  Object.values(tree).flatMap(({ bases }) => bases);

// ---- PoE2 ----------------------------------------------------------------------------------------

async function buildPoe2(
  deps: CraftingDeps,
  etags: Record<string, string>,
  inputs: Inputs,
  gameMods: GameMods | undefined,
  now: string,
): Promise<Build> {
  const tradeInput = inputs['trade-stats'];
  const trade = await inStep('trade-stats', () =>
    tradeInput.bytes ? parseTradeStats(tradeInput.bytes) : undefined,
  );
  const loaded = await inStep('mods', () =>
    loadSources(deps.web, 'poe2', POE2_SOURCES, etags as Record<keyof typeof POE2_SOURCES, string>),
  );
  const texts = (name: keyof typeof loaded): RepoeTranslation[] =>
    loaded[name] as RepoeTranslation[];
  const source = {
    mods: loaded.mods as RepoeMods,
    baseItems: loaded.baseItems as RepoeBaseItems,
    uniques: loaded.uniques as RepoeUniques,
  };
  const bases = await inStep('mods', () =>
    buildPoe2Bases({
      ...source,
      modsByBase: loaded.modsByBase as RepoeModsByBase,
      translations: {
        stat: texts('stat'),
        endgame_map: texts('endgame_map'),
        tablet: texts('tablet'),
        sanctum_relic: texts('sanctum_relic'),
      },
      tradeStats: trade?.stats,
      gameMods,
    }),
  );
  const { usedMods, ...counts } = countLines(bases);
  return {
    source,
    usedMods,
    pools: linesPerPool(bases),
    counts: { ...counts, groups: poe2Index(bases, '').groups.length },
    files: (builtAt) => ({
      'index.json': JSON.stringify(poe2Index(bases, builtAt)),
      ...Object.fromEntries(bases.map((base) => [baseFile(base.key), JSON.stringify(base)])),
    }),
    steps: [
      modsStep(counts, now),
      {
        id: 'trade-stats',
        label: 'Trade stat ids',
        state: trade ? 'ok' : 'missing',
        at: trade ? now : null,
        detail: trade
          ? `${count(trade.entries)} entries, ${count(counts.tradeMatched)} mod lines matched`
          : 'The PoE2 trade lists are not stored, so no line has a trade id',
      },
    ],
  };
}

function linesPerPool(bases: readonly Poe2Base[]): Record<string, number> {
  const pools: Record<string, number> = {};
  for (const [name, lines] of bases.flatMap((base) => Object.entries(base.pools))) {
    pools[name] = (pools[name] ?? 0) + lines.length;
  }
  return pools;
}

const baseFile = (key: string): string => `bases/${key}.json`;

// ---- Checks --------------------------------------------------------------------------------------

const count = (value: number): string => value.toLocaleString('en-US');

const modsStep = (counts: LineCounts, now: string): CraftingStep => ({
  id: 'mods',
  label: 'Mods and bases (RePoE)',
  state: 'ok',
  at: now,
  detail: `${count(counts.bases)} bases, ${count(counts.modLines)} mod lines, ${count(counts.tiers)} tiers`,
});

async function currentCounts(
  game: GameId,
  store: ObjectStore,
  current: Pointer | undefined,
  log: (message: string) => void,
): Promise<PublishedCounts | undefined> {
  if (!current) return undefined;
  const read = <T>(file: string): Promise<T | undefined> =>
    getJson<T>(store, versionKey('catalogs', current.version, file));
  if (game === 'poe1') {
    const tree = await read<ModTree>('mod_tree.json');
    if (tree) return { ...countLines(basesOfTree(tree)), pools: {} };
  } else {
    const index = await read<Poe2Index>('index.json');
    const keys = index?.groups.flatMap(({ bases }) => bases.map(({ key }) => key)) ?? [];
    const found = await Promise.all(keys.map((key) => read<Poe2Base>(baseFile(key))));
    const bases = found.filter((base) => base !== undefined);
    if (index) return { ...countLines(bases), pools: linesPerPool(bases) };
  }
  log(`version ${current.version} has no files to compare with`);
  return undefined;
}

function refuseShrunken(
  next: PublishedCounts,
  current: PublishedCounts | undefined,
  game: GameId,
): void {
  if (!current) return;
  const checks: [label: string, next: number, current: number][] = [
    ['bases', next.bases, current.bases],
    ...Object.entries(current.pools).map(([pool, lines]): [string, number, number] => [
      `mod lines in the pool ${pool}`,
      next.pools[pool] ?? 0,
      lines,
    ]),
    ['mod lines', next.modLines, current.modLines],
    ['tiers', next.tiers, current.tiers],
  ];
  for (const [label, now, before] of checks) {
    if (now >= before * MIN_SHARE) continue;
    const pointer = `${game === 'poe2' ? 'poe2/' : ''}${PLANNER_PREFIX}catalogs/current.json`;
    throw new Error(
      `only ${count(now)} ${label}, the current version has ${count(before)}. ` +
        `If that is right, delete ${pointer} in R2 and run again`,
    );
  }
}

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
