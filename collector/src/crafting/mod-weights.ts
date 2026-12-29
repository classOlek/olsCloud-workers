/**
 * Estimated spawn weights of PoE2's mods, joined to our own catalog and stored as one file. The game
 * files have no weights; these are the community's, as Craft of Exile (CoE) uses them. This file is the only
 * place for them, and it says `estimated`. `catalogs/` stays free of anything that looks like a weight.
 *
 * One request for the page, a second for the data when something is new, never a retry. Whatever
 * looks wrong throws before anything is written, so the last good file stays.
 */
import { getJson, putJson, type ObjectStore } from '../checkpoint/object-store.js';
import { PublicError } from '../price-check/public-error.js';
import type { Clock } from '../rate-limit/clock.js';
import type { HttpClient, HttpResponse } from '../sources/types.js';
import {
  COE_PAGE,
  dataUrl,
  parseCoeData,
  parseCoePage,
  UNKNOWN_POOLS,
  type CoeClass,
  type CoeData,
  type CoeItemMods,
  type CoeMethod,
  type CoeRelease,
  type ModType,
  type PoolName,
} from './coe-data.js';
import { parseTradeStats } from './crafting-data.js';
import { parseGameMods, type GameMods } from './game-mods.js';
import {
  inputKey,
  PLANNER_PREFIX,
  publishVersion,
  readPointer,
  sha256,
  versionKey,
  versionOf,
  type Pointer,
} from './planner-store.js';
import {
  poe2BaseItems,
  poe2CraftedLines,
  type Poe2Base,
  type Poe2Index,
  type Poe2Line,
} from './poe2-catalog.js';
import type { RepoeBaseItems, RepoeMods, RepoeModsByBase, RepoeTranslation } from './repoe.js';
import { loadSources, POE2_SOURCES, sourceEtags } from './sources.js';
import type { TradeStats } from './trade-ids.js';
import { TRADE_STATS_PATH } from '../trade/trade-lists.js';
import { isSameFile, type Web } from './web.js';

const OLD_CATALOG = 'the catalog is older than the game files: run crafting-data';

/** Names the status file. */
export const MOD_WEIGHTS_WORKER = 'mod-weights';

/** Raise it when a change of this code changes what it builds, or the next run is skipped. */
const BUILDER_VERSION = 3;

const AREA = 'mod-weights';
const FILE = 'mod-weights.json';
const STATE_KEY = `${PLANNER_PREFIX}${AREA}/build-state.json`;
const PAUSE_MILLIS = 5_000;
const TIMEOUT_MILLIS = 120_000;

/** Groups of our catalog whose weights nobody knows. All others are equipment. */
const UNKNOWN_GROUPS = ['Flasks', 'Charms', 'Jewels', 'Waystones', 'Tablets', 'Relics'];
/** Share of an equipment's prefixes and suffixes that must have a weight, in all and per base. */
const MIN_COVERAGE = 0.98;
const MIN_COVERAGE_OF_BASE = 0.95;
/** Share of the mods that may differ from the game files, or be gone from them. */
const MAX_FOREIGN_MODS = 0.01;
/** A patch changes a few weights: 0.3 % from 0.5.5.5 to 1.0.1.1. */
const MAX_CHANGED = 0.25;
const MIN_SHARE = 0.8;

/**
 * This body armour rolls ring mods too and has other weights than its base's other items. Its Genesis
 * Tree weights are the only ones of that pool that somebody has measured. "Runeforged Grasping Mail" and
 * the like are the same.
 */
const isGraspingMail = (name: string): boolean => name.endsWith('Grasping Mail');

/**
 * The version of the site's code that `RULES` and the tables in coe-data.ts were last compared with. Until it is
 * the site's current one, every run says so. Raise `BUILDER_VERSION` too when a rule changed.
 *
 * One known difference, deliberately not followed: since 1798579884 the site also offers desecrated mods on items below
 * item level 65. Nothing in the game's text confirms it, and nothing in this file depends on it.
 */
export const RULES_CODE_VERSION = '1798579884';

/** The rules that are in the site's code and not in its data. */
const RULES = {
  /** Chance that 1, 2 or 3 of the three choices of a desecration are desecrated mods. */
  desecratedPicks: [0.8464, 0.1472, 0.0064],
  /** Chance of each number of mods of a new rare item: 3 or 4 on jewels, 4 to 6 on others. */
  affixCounts: { jewel4: [0.65, 0.35], rare6: [2 / 3, 1 / 4, 1 / 12] },
};

export type WeightPool =
  /** `unknown`: mods of this pool without a weight. */
  | { known: true; weights: Record<string, number>; unknown?: string[] }
  | { known: false; mods: string[] };

type WeightPools = Partial<Record<PoolName, WeightPool>>;

export interface ModWeights {
  schema: 1;
  game: 'poe2';
  estimated: true;
  builder: number;
  source: CoeRelease & {
    name: string;
    page: string;
    url: string;
    lastModified: string | null;
    sha256: string;
  };
  fetchedAt: string;
  catalogVersion: string;
  /** Prefixes and suffixes of the catalog per base, and how many have a weight. */
  joined: { pairs: number; known: number };
  rules: typeof RULES;
  mods: Record<string, ModFacts>;
  /**
   * The mods that an essence or alloy gives to a base whose pools in the catalog lack them, each as a line of the
   * catalog with one tier. Which bases these are is in `essences`. All of it is from the game files.
   */
  lines: Record<string, Poe2Line>;
  /** By the catalog's key of the base. */
  bases: Record<
    string,
    {
      /** Null when the source does not know the base yet. */
      coeClass: number | null;
      pools: WeightPools;
      /** Items of this base that `pools` is wrong for. A consumer must refuse them, by name or key. */
      variants?: {
        supported: false;
        coeClass: number;
        names: string[];
        baseItems: string[];
        pools: WeightPools;
      }[];
      /** Names of items that the source does not know yet. `pools` may be wrong for them. */
      unknownItems?: string[];
      /** By name, the items that hold more or fewer prefixes and suffixes than normal, and by how many. */
      limits?: Record<string, Limits>;
    }
  >;
  essences: { item: string; name: string; tier: string; outcomes: Outcome[] }[];
  emotions: { item: string; name: string; outcomes: Outcome[] }[];
  omens: { action: string; item: string; name: string }[];
  methods: (Omit<CoeMethod, 'label'> & { name: string })[];
}

interface Limits {
  prefix: number;
  suffix: number;
}

interface ModFacts {
  type: ModType;
  /** The game's type of the mod. Its tiers have it in common. */
  modType: string;
  families: string[];
  level: number;
  tags: string[];
  /** Tags that an item gets with this mod. Only those that keep other mods of this file away. */
  addsTags?: string[];
  /** The mod cannot roll on an item that got one of these tags from another mod. */
  blockedByTags?: string[];
}

/** One of `mods` is added to an item of one of `bases`. */
interface Outcome {
  mods: string[];
  bases: string[];
}

/** Everybody can read it in the log, so it has counts and versions only. */
export interface ModWeightsSummary {
  version: string;
  versionBuiltAt: string;
  changed: boolean;
  patch: string;
  dataVersion: string;
  codeVersion: string;
  /** Nobody has compared `RULES` with this version of the site's code yet. */
  rulesOutdated: boolean;
  catalogVersion: string;
  counts: Counts;
}

type Counts = Record<
  'bases' | 'mods' | 'pairs' | 'known' | 'essences' | 'emotions' | 'omens' | 'methods' | 'lines',
  number
>;

export interface ModWeightsDeps {
  clock: Clock;
  /** For Craft of Exile. It never repeats a request. */
  http: HttpClient;
  /** For the game files. */
  web: Web;
  /** The game's own data. */
  store: ObjectStore;
  log: (message: string) => void;
}

export interface ModWeightsConfig {
  userAgent: string;
  /** The operator has looked at a refused change and wants it. */
  acceptChanges: boolean;
}

/** What the current version was built from, to find out whether anything is new. */
interface BuildState {
  version: string;
  read: {
    builder: number;
    release: CoeRelease;
    catalog: string;
    /** Names and mods outside the catalog come from them too. */
    gameFiles: Record<string, string>;
    /** Hashes of the trade site's list and the game's mod table; null for one that is missing. */
    inputs: Record<keyof Inputs, string | null>;
  };
}

export async function buildModWeights(
  config: ModWeightsConfig,
  deps: ModWeightsDeps,
): Promise<ModWeightsSummary> {
  const { store, clock, log } = deps;
  // Read before the requests, so that a broken store costs the site none.
  const current = await readPointer(store, AREA);
  const before =
    current && (await getJson<ModWeights>(store, versionKey(AREA, current.version, FILE)));
  if (current && !before) log(`version ${current.version} has no file to compare with`);
  const catalog = await readCatalog(store);
  const inputs = await readInputs(store);

  const etags = await fromGameFiles(() => sourceEtags(deps.web, 'poe2', GAME_FILES));
  const release = parseCoePage((await request(COE_PAGE, config, deps)).body);
  const read: BuildState['read'] = {
    builder: BUILDER_VERSION,
    release,
    catalog: catalog.version,
    gameFiles: etags,
    inputs: { tradeStats: hashOf(inputs.tradeStats), gameMods: hashOf(inputs.gameMods) },
  };
  if (release.codeVersion !== RULES_CODE_VERSION) {
    log(
      `the site's code is ${release.codeVersion}, our copy of its rules is from ${RULES_CODE_VERSION}: ` +
        'compare them, then change RULES_CODE_VERSION',
    );
  }
  const last = await getJson<BuildState>(store, STATE_KEY);
  if (current && before && last?.version === current.version && isSameBuild(last.read, read)) {
    log(`nothing changed since version ${current.version}`);
    return summaryOf(before, current, false);
  }

  const gameFiles = await fromGameFiles(() => loadSources(deps.web, 'poe2', GAME_FILES, etags));
  const names = parseInputs(inputs, log);
  await clock.sleep(PAUSE_MILLIS);
  const now = new Date(clock.now()).toISOString();
  const response = await request(`${dataUrl(release)}?v=${release.version}`, config, deps);
  const file: ModWeights = {
    schema: 1,
    game: 'poe2',
    estimated: true,
    builder: BUILDER_VERSION,
    source: {
      name: 'Craft of Exile',
      page: COE_PAGE,
      url: dataUrl(release),
      ...release,
      lastModified: isoDate(response.headers['last-modified']),
      sha256: sha256(response.body),
    },
    fetchedAt: now,
    catalogVersion: catalog.version,
    ...join(
      parseCoeData(response.body),
      catalog.bases,
      { ...(gameFiles as unknown as GameFiles), ...names },
      log,
    ),
  };
  refuseThinCoverage(file, catalog.bases);
  if (before && !config.acceptChanges) refuseBigChange(file, before);

  const files = (fetchedAt: string): Record<string, string> => ({
    [FILE]: JSON.stringify({ ...file, fetchedAt }),
  });
  let pointer: Pointer = { version: versionOf(files('')), builtAt: now };
  const changed = pointer.version !== current?.version;
  if (current && !changed) {
    pointer = current;
    log(`still version ${current.version}`);
  } else {
    await publishVersion(store, AREA, current, pointer, files(now));
    log(`published version ${pointer.version} (before: ${current?.version ?? 'none'})`);
  }
  // Last: after a run that stopped earlier, the next one must not take this build for done.
  await putJson(store, STATE_KEY, { version: pointer.version, read } satisfies BuildState, true);
  return summaryOf(file, pointer, changed);
}

const isSameBuild = (last: BuildState['read'], read: BuildState['read']): boolean =>
  JSON.stringify({ ...last, gameFiles: null }) === JSON.stringify({ ...read, gameFiles: null }) &&
  Object.entries(read.gameFiles).every(([name, etag]) =>
    isSameFile(last.gameFiles[name] ?? '', etag),
  );

const summaryOf = (file: ModWeights, pointer: Pointer, changed: boolean): ModWeightsSummary => ({
  version: pointer.version,
  versionBuiltAt: pointer.builtAt,
  changed,
  patch: file.source.patch,
  dataVersion: file.source.version,
  codeVersion: file.source.codeVersion,
  rulesOutdated: file.source.codeVersion !== RULES_CODE_VERSION,
  catalogVersion: file.catalogVersion,
  counts: countsOf(file),
});

const countsOf = (file: ModWeights): Counts => ({
  bases: Object.keys(file.bases).length,
  mods: Object.keys(file.mods).length,
  ...file.joined,
  essences: file.essences.length,
  emotions: file.emotions.length,
  omens: file.omens.length,
  methods: file.methods.length,
  // Files from before builder 3 have none.
  lines: Object.keys((file as Partial<ModWeights>).lines ?? {}).length,
});

const isoDate = (header: string | undefined): string | null => {
  const millis = Date.parse(header ?? '');
  return Number.isNaN(millis) ? null : new Date(millis).toISOString();
};

// ---- Sources -------------------------------------------------------------------------------------

/** Any answer but 200 ends the run. */
async function request(
  url: string,
  { userAgent }: ModWeightsConfig,
  { http }: ModWeightsDeps,
): Promise<HttpResponse> {
  let response: HttpResponse;
  try {
    response = await http({
      url,
      headers: { 'user-agent': userAgent },
      timeoutMillis: TIMEOUT_MILLIS,
    });
  } catch {
    throw new PublicError(`${url}: no answer`);
  }
  if (response.status !== 200) throw new PublicError(`${url}: HTTP ${response.status}`);
  return response;
}

async function readCatalog(store: ObjectStore): Promise<{ version: string; bases: Poe2Base[] }> {
  const version = (await readPointer(store, 'catalogs'))?.version;
  if (version === undefined) throw new PublicError('no catalog yet: run crafting-data first');
  const read = async <T>(file: string): Promise<T> => {
    const found = await getJson<T>(store, versionKey('catalogs', version, file));
    if (!found) throw new PublicError(`catalog ${version} is incomplete`);
    return found;
  };
  const { groups } = await read<Poe2Index>('index.json');
  const keys = groups.flatMap(({ bases }) => bases.map(({ key }) => key));
  return {
    version,
    bases: await Promise.all(keys.map((key) => read<Poe2Base>(`bases/${key}.json`))),
  };
}

interface GameFiles {
  mods: RepoeMods;
  modsByBase: RepoeModsByBase;
  baseItems: RepoeBaseItems;
  stat: RepoeTranslation[];
  endgame_map: RepoeTranslation[];
  tablet: RepoeTranslation[];
  sanctum_relic: RepoeTranslation[];
}

const GAME_FILES = {
  mods: POE2_SOURCES.mods,
  modsByBase: POE2_SOURCES.modsByBase,
  baseItems: POE2_SOURCES.baseItems,
  stat: POE2_SOURCES.stat,
  endgame_map: POE2_SOURCES.endgame_map,
  tablet: POE2_SOURCES.tablet,
  sanctum_relic: POE2_SOURCES.sanctum_relic,
};

/** The catalog's other two inputs. A mod must have the same `statId` here and there. */
interface Inputs {
  tradeStats: Uint8Array | undefined;
  gameMods: Uint8Array | undefined;
}

const readInputs = async (store: ObjectStore): Promise<Inputs> => ({
  tradeStats: await store.get(TRADE_STATS_PATH),
  gameMods: await store.get(inputKey('game-mods.json.gz')),
});

const hashOf = (bytes: Uint8Array | undefined): string | null => (bytes ? sha256(bytes) : null);

interface Names {
  tradeStats: TradeStats | undefined;
  gameMods: GameMods | undefined;
}

/** As the catalog's build: it goes on without the game's table when it cannot read it. */
function parseInputs(inputs: Inputs, log: (message: string) => void): Names {
  let tradeStats: TradeStats | undefined;
  try {
    tradeStats = inputs.tradeStats && parseTradeStats(inputs.tradeStats).stats;
  } catch {
    throw new PublicError("the trade site's list of stats cannot be read");
  }
  if (!tradeStats) log("the trade site's list of stats is not stored: no line has a trade id");
  try {
    return { tradeStats, gameMods: inputs.gameMods && parseGameMods(inputs.gameMods, 'poe2') };
  } catch {
    log("the game's mod table is not used: it cannot be read");
    return { tradeStats, gameMods: undefined };
  }
}

async function fromGameFiles<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    // Its messages have only the address and the status.
    throw new PublicError(`game files: ${err instanceof Error ? err.message : 'unknown error'}`);
  }
}

// ---- Joining -------------------------------------------------------------------------------------

type Joined = Pick<
  ModWeights,
  'joined' | 'rules' | 'mods' | 'lines' | 'bases' | 'essences' | 'emotions' | 'omens' | 'methods'
>;

function join(
  data: CoeData,
  catalog: readonly Poe2Base[],
  game: GameFiles & Names,
  log: (message: string) => void,
): Joined {
  const foreign = foreignMods(data, game.mods);
  const itemsOf = poe2BaseItems(game);
  const graspingMail = graspingMailClass(data, game.baseItems);
  const bases: ModWeights['bases'] = {};
  const keysOfClass = new Map<number, string[]>();
  let unknownItems = 0;
  let notInCatalog = 0;

  for (const base of catalog) {
    const items = itemsOf.get(base.key) ?? [];
    const itemsIn = (coeClass: number | undefined): typeof items =>
      items.filter(({ id }) => data.classOfItem.get(id) === coeClass);
    const limits = limitsOf(items, game);
    const classes = [...new Set(items.map(({ id }) => data.classOfItem.get(id)))].filter(
      (id) => id !== undefined && id !== graspingMail,
    );
    if (classes.length !== 1 && UNKNOWN_GROUPS.includes(base.group)) {
      // Nothing is lost: the catalog knows the mods, and nobody their weights.
      bases[base.key] = { coeClass: null, pools: poolsOfCatalog(base), ...limits };
      log(`${base.key} has ${classes.length} classes at the source: published as unknown`);
      continue;
    }
    if (classes.length !== 1) {
      throw new PublicError(`${base.key} has ${classes.length} classes at the source, not 1`);
    }
    const coeClass = classes[0]!;
    keysOfClass.set(coeClass, [...(keysOfClass.get(coeClass) ?? []), base.key]);
    const pools = poolsOf(data.classes.get(coeClass)!, foreign, false);
    notInCatalog += alignWithCatalog(pools, base);
    const entry: ModWeights['bases'][string] = { coeClass, pools, ...limits };

    const mail = graspingMail === undefined ? [] : itemsIn(graspingMail);
    if (graspingMail !== undefined && mail.length > 0) {
      entry.variants = [
        {
          supported: false,
          coeClass: graspingMail,
          names: [...new Set(mail.map(({ name }) => name))].sort(),
          baseItems: mail.map(({ id }) => id).sort(),
          pools: poolsOf(data.classes.get(graspingMail)!, foreign, true),
        },
      ];
    }
    // "[DNT] ..." is not in the game.
    const unknown = itemsIn(undefined).filter(({ name }) => !name.startsWith('[DNT'));
    if (unknown.length > 0) {
      entry.unknownItems = [...new Set(unknown.map(({ name }) => name))].sort();
    }
    unknownItems += unknown.length;
    bases[base.key] = entry;
  }

  const nameOf = (item: string): string => game.baseItems[item]?.name ?? '';
  const outcomes = ({ byClass }: CoeItemMods): Outcome[] => {
    const found = new Map<string, Outcome>();
    for (const [coeClass, all] of byClass) {
      const mods = all.filter((mod) => !foreign.has(mod));
      const keys = keysOfClass.get(coeClass) ?? [];
      if (mods.length === 0 || keys.length === 0) continue;
      const same = JSON.stringify(mods);
      if (!found.has(same)) found.set(same, { mods, bases: [] });
      found.get(same)!.bases.push(...keys);
    }
    return [...found.values()];
  };
  const essences = data.essences.map((essence) => ({
    item: essence.item,
    name: nameOf(essence.item),
    tier: essence.tier,
    outcomes: outcomes(essence),
  }));
  const emotions = data.emotions.map((emotion) => ({
    item: emotion.item,
    name: nameOf(emotion.item),
    outcomes: outcomes(emotion),
  }));

  log(
    `${foreign.size} mods left out because the game files differ, ` +
      `${notInCatalog} because the catalog lacks them, ${unknownItems} items unknown at the source`,
  );
  const joined = catalog.map((base) => coverageOf(bases[base.key]!.pools, base));
  return {
    joined: { pairs: sum(joined, 'pairs'), known: sum(joined, 'known') },
    rules: RULES,
    mods: modTable(data, game.mods, bases, [...essences, ...emotions]),
    lines: linesOf(essences, catalog, game, log),
    bases,
    essences,
    emotions,
    omens: data.omens.map(({ action, item }) => ({ action, item, name: nameOf(item) })),
    methods: data.methods.map(({ label, ...method }) => ({
      ...method,
      name: label ?? (method.item === undefined ? '' : nameOf(method.item)),
    })),
  };
}

function linesOf(
  essences: readonly { outcomes: Outcome[] }[],
  catalog: readonly Poe2Base[],
  game: GameFiles & Names,
  log: (message: string) => void,
): ModWeights['lines'] {
  const has = new Map(
    catalog.map((base) => [
      base.key,
      new Set(Object.keys(base.pools).flatMap((pool) => catalogMods(base, pool))),
    ]),
  );
  const wanted = new Map<string, string[]>();
  for (const { mods, bases } of essences.flatMap(({ outcomes }) => outcomes)) {
    for (const mod of mods) {
      const without = bases.filter((key) => !has.get(key)?.has(mod));
      if (without.length > 0) wanted.set(mod, [...(wanted.get(mod) ?? []), ...without]);
    }
  }
  if ([...wanted.keys()].some((name) => !game.mods[name])) throw new PublicError(OLD_CATALOG);
  const { stat, endgame_map, tablet, sanctum_relic } = game;
  const translations = { stat, endgame_map, tablet, sanctum_relic };
  const lines = poe2CraftedLines({ ...game, translations }, wanted);
  const all = [...lines.values()];
  const nameless = all.filter(({ statId }) => statId === null).length;
  const unsearchable = all.filter(({ tradeStatIds }) => !tradeStatIds).length;
  log(
    `${all.length} mods of essences are not in the catalog, ${unsearchable} without a trade id, ` +
      `${nameless} without a stat that has a text`,
  );
  return Object.fromEntries([...lines].sort(([a], [b]) => (a < b ? -1 : 1)));
}

const LIMIT_STATS: Record<string, keyof Limits> = {
  'local_maximum_prefixes_allowed_+': 'prefix',
  'local_maximum_suffixes_allowed_+': 'suffix',
};

/** From the implicits. Anything that cannot be read as one fixed number per name is an error. */
function limitsOf(
  items: readonly { id: string; name: string }[],
  { mods, baseItems }: GameFiles,
): { limits?: Record<string, Limits> } {
  const found = new Map<string, Limits>();
  for (const { id, name } of items) {
    const limits: Limits = { prefix: 0, suffix: 0 };
    const stats = baseItems[id]!.implicits.flatMap((implicit) => {
      if (!mods[implicit]) throw new PublicError('the game files lack the implicit of an item');
      return mods[implicit].stats;
    });
    for (const { id: stat, min, max } of stats) {
      if (!/(prefix|suffix)es_allowed/.test(stat)) continue;
      const side = LIMIT_STATS[stat];
      if (!side || min !== max || !Number.isInteger(min)) {
        throw new PublicError('an implicit changes the number of mods in an unknown way');
      }
      limits[side] += min;
    }
    const other = found.get(name);
    if (other && (other.prefix !== limits.prefix || other.suffix !== limits.suffix)) {
      throw new PublicError('two items of one name hold different numbers of mods');
    }
    found.set(name, limits);
  }
  const changed = [...found].filter(([, { prefix, suffix }]) => prefix !== 0 || suffix !== 0);
  return changed.length > 0 ? { limits: Object.fromEntries(changed) } : {};
}

/** Undefined when the source does not have it. Its class must hold nothing else, and all of it. */
function graspingMailClass(data: CoeData, items: RepoeBaseItems): number | undefined {
  const known = [...data.classOfItem].flatMap(([id, coeClass]) =>
    items[id] ? [{ coeClass, isMail: isGraspingMail(items[id].name) }] : [],
  );
  const classes = new Set(known.filter(({ isMail }) => isMail).map(({ coeClass }) => coeClass));
  if (classes.size > 1) throw new PublicError('Grasping Mail is spread over several classes');
  const [mail] = classes;
  if (known.some(({ coeClass, isMail }) => coeClass === mail && !isMail)) {
    throw new PublicError('the class of Grasping Mail has other items too');
  }
  return mail;
}

/** The mods that the game files lack or put into other families. A few can be between two patches. */
function foreignMods(data: CoeData, mods: RepoeMods): Set<string> {
  const foreign = new Set<string>();
  for (const { name, families } of data.mods.values()) {
    const groups = Object.hasOwn(mods, name) ? mods[name]!.groups : undefined;
    if (!groups || !isSameSet(groups, families)) foreign.add(name);
  }
  if (foreign.size > data.mods.size * MAX_FOREIGN_MODS) {
    throw new PublicError(
      `${foreign.size} of ${data.mods.size} mods do not have the families of the game files`,
    );
  }
  return foreign;
}

const isSameSet = (a: readonly string[], b: readonly string[]): boolean =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/**
 * A number is a placeholder when the site calls the weights of the pool or of the item group unknown,
 * and also when it is 1. It is left out then, so that nobody can take it for a weight.
 */
function poolsOf(
  { pools, weightsUnknown }: CoeClass,
  foreign: ReadonlySet<string>,
  isMail: boolean,
): WeightPools {
  const result: WeightPools = {};
  for (const [pool, numbers] of pools) {
    const listed = UNKNOWN_POOLS.includes(pool) && !(isMail && pool === 'genesisTree');
    const mods = [...numbers].filter(([name]) => !foreign.has(name)).sort(byName);
    const weights = weightsUnknown || listed ? [] : mods.filter(([, weight]) => weight > 1);
    result[pool] = weightPool(
      Object.fromEntries(weights),
      mods.map(([name]) => name),
    );
  }
  return result;
}

const byName = ([a]: [string, number], [b]: [string, number]): number =>
  a < b ? -1 : a > b ? 1 : 0;

function weightPool(weights: Record<string, number>, mods: string[]): WeightPool {
  const unknown = mods.filter((name) => !Object.hasOwn(weights, name));
  if (unknown.length === mods.length) return { known: false, mods };
  return { known: true, weights, ...(unknown.length > 0 ? { unknown } : {}) };
}

const catalogMods = (base: Poe2Base, pool = 'Base'): string[] => [
  ...new Set(
    (base.pools[pool] ?? []).flatMap(({ tiers }) => tiers.map((tier) => tier.internalName)),
  ),
];

function poolsOfCatalog(base: Poe2Base): WeightPools {
  const corrupted = catalogMods(base, 'Corrupted').sort();
  return {
    base: { known: false, mods: catalogMods(base).sort() },
    ...(corrupted.length > 0 ? { corrupted: { known: false, mods: corrupted } } : {}),
  };
}

/** Our catalog decides what can roll normally. Returns how many mods it does not have. */
function alignWithCatalog(pools: WeightPools, base: Poe2Base): number {
  const mods = catalogMods(base).sort();
  const pool = pools.base;
  const before = pool ? (pool.known ? pool.weights : {}) : {};
  const all = pool
    ? pool.known
      ? [...Object.keys(before), ...(pool.unknown ?? [])]
      : pool.mods
    : [];
  const wanted = new Set(mods);
  const weights = Object.entries(before).filter(([name]) => wanted.has(name));
  pools.base = weightPool(Object.fromEntries(weights), mods);
  return all.filter((name) => !wanted.has(name)).length;
}

function coverageOf(pools: WeightPools, base: Poe2Base): { pairs: number; known: number } {
  const known = pools.base?.known ? Object.keys(pools.base.weights).length : 0;
  return { pairs: catalogMods(base).length, known };
}

const sum = <K extends string>(rows: readonly Record<K, number>[], field: K): number =>
  rows.reduce((total, row) => total + row[field], 0);

/** Every mod that the file names. All but the side is from the game files. */
function modTable(
  data: CoeData,
  mods: RepoeMods,
  bases: ModWeights['bases'],
  adding: readonly { outcomes: Outcome[] }[],
): ModWeights['mods'] {
  const used = new Set(
    adding.flatMap(({ outcomes }) => outcomes.flatMap((outcome) => outcome.mods)),
  );
  for (const base of Object.values(bases)) {
    for (const { pools } of [base, ...(base.variants ?? [])]) {
      for (const pool of Object.values(pools)) {
        const names = pool.known
          ? [...Object.keys(pool.weights), ...(pool.unknown ?? [])]
          : pool.mods;
        for (const name of names) used.add(name);
      }
    }
  }
  const names = [...used].sort();
  if (names.some((name) => !mods[name])) {
    throw new PublicError(OLD_CATALOG);
  }
  const added = new Set(names.flatMap((name) => mods[name]!.adds_tags));
  const blockers = new Map(names.map((name) => [name, blockingTags(mods[name]!, added)]));
  const blocking = new Set([...blockers.values()].flat());
  return Object.fromEntries(
    names.map((name) => {
      const mod = mods[name]!;
      const addsTags = mod.adds_tags.filter((tag) => blocking.has(tag));
      const blockedByTags = blockers.get(name)!;
      const facts: ModFacts = {
        type: data.mods.get(name)?.type ?? (mod.generation_type as ModType),
        modType: mod.type,
        families: mod.groups,
        level: mod.required_level,
        tags: mod.implicit_tags,
        ...(addsTags.length > 0 ? { addsTags } : {}),
        ...(blockedByTags.length > 0 ? { blockedByTags } : {}),
      };
      return [name, facts];
    }),
  );
}

/**
 * The tags among `added` that keep the mod away. So far they all come before every tag that lets it roll, so this
 * is a fact of the mod. Otherwise it would depend on the base, and the file could not say it.
 */
function blockingTags({ spawn_weights }: RepoeMods[string], added: ReadonlySet<string>): string[] {
  const allowed = spawn_weights.findIndex(({ weight }) => weight > 0);
  if (allowed === -1) return [];
  const relevant = spawn_weights.filter(({ tag }) => added.has(tag));
  const blocking = spawn_weights.slice(0, allowed).filter(({ tag }) => added.has(tag));
  if (relevant.length !== blocking.length) {
    throw new PublicError('a tag that a mod adds has another effect than to block mods');
  }
  return blocking.map(({ tag }) => tag);
}

// ---- Checks --------------------------------------------------------------------------------------

function refuseThinCoverage({ bases }: ModWeights, catalog: readonly Poe2Base[]): void {
  const equipment = catalog
    .filter(({ group }) => !UNKNOWN_GROUPS.includes(group))
    .map((base) => ({ key: base.key, ...coverageOf(bases[base.key]!.pools, base) }));
  const pairs = sum(equipment, 'pairs');
  const known = sum(equipment, 'known');
  if (pairs === 0 || known < pairs * MIN_COVERAGE) {
    throw new PublicError(`only ${known} of ${pairs} mods of equipment have a weight`);
  }
  const thin = equipment.find((base) => base.known < base.pairs * MIN_COVERAGE_OF_BASE);
  if (thin) {
    throw new PublicError(`only ${thin.known} of ${thin.pairs} mods of ${thin.key} have a weight`);
  }
  // Prefixes alone can be flat, such as those of boots. A whole base is not: that is a placeholder.
  const flat = equipment.find(({ key }) => {
    const pool = bases[key]!.pools.base;
    return pool?.known && new Set(Object.values(pool.weights)).size === 1;
  });
  if (flat) throw new PublicError(`all mods of ${flat.key} have the same weight`);
}

function refuseBigChange(next: ModWeights, before: ModWeights): void {
  const accept = 'If that is right, start the workflow again with "accept_changes"';
  const counts = countsOf(next);
  for (const [what, count] of Object.entries(countsOf(before)) as [keyof Counts, number][]) {
    if (counts[what] >= count * MIN_SHARE) continue;
    throw new PublicError(
      `only ${counts[what]} ${what}, the current version has ${count}. ${accept}`,
    );
  }
  const searchable = searchableLines(next);
  if (searchable < searchableLines(before) * MIN_SHARE) {
    throw new PublicError(
      `only ${searchable} lines have a trade id, the current version has ${searchableLines(before)}. ${accept}`,
    );
  }
  const old = weightsOf(before);
  const now = weightsOf(next);
  const changed = [...old].filter(([pair, weight]) => now.get(pair) !== weight).length;
  if (changed > old.size * MAX_CHANGED) {
    throw new PublicError(`${changed} of ${old.size} weights changed or are gone. ${accept}`);
  }
}

const searchableLines = ({ lines }: Partial<ModWeights>): number =>
  Object.values(lines ?? {}).filter(({ tradeStatIds }) => tradeStatIds).length;

function weightsOf({ bases }: ModWeights): Map<string, number> {
  const weights = new Map<string, number>();
  for (const [key, base] of Object.entries(bases)) {
    for (const [i, { pools }] of [base, ...(base.variants ?? [])].entries()) {
      for (const [name, pool] of Object.entries(pools)) {
        if (!pool.known) continue;
        for (const [mod, weight] of Object.entries(pool.weights)) {
          weights.set(`${key} ${i} ${name} ${mod}`, weight);
        }
      }
    }
  }
  return weights;
}
