/**
 * Runs the price engine: Exiled Exchange 2 (EE2) as one file, built by `collector/engine/build.ts`.
 *
 * EE2 is code of somebody else that updates itself. So it runs in a process of its own that has an
 * empty environment, may read its own file and nothing else, and has a time limit. From Node 25 on
 * the permission model also keeps it off the network, which is why the workflows use Node 26.
 *
 * What it prints on stderr is thrown away: this repository's logs are public, and it names the item.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getJson, type ObjectStore } from '../checkpoint/object-store.js';
import { hasRules, readOutcome, type PricingBase, type RulesOutcome } from './pricing-rules.js';
import { PublicError } from './public-error.js';

export const ENGINE_PREFIX = 'price-checks/engine/';
export const ENGINE_POINTER = `${ENGINE_PREFIX}current.json`;

/** What the pointer says about the engine in use. */
export interface EngineInfo {
  /** EE2's version. */
  version: string;
  /** Below the game's prefix. */
  key: string;
  sha256: string;
  builtAt: string;
  /** Of our own part, `BUILDER_VERSION`. */
  builder: number;
}

export interface EngineFilter {
  text: string;
  tag: string;
  enabled: boolean;
  min: number | null;
  max: number | null;
  value: number | null;
  tradeIds: string[];
}

export interface EngineSearch {
  /** Body of the search request. */
  query: Record<string, unknown>;
  filters: EngineFilter[];
  unknownMods: string[];
}

/** An entry of poe.ninja, by the names of EE2. */
export interface NinjaEntry {
  /** "UNIQUE", "ITEM" or "GEM". */
  ns: string;
  name: string;
  variant: string | null;
}

export interface EngineInput {
  text: string;
  league: string;
  /** Those that the item may be of, with their pricing rules. */
  bases?: PricingBase[] | undefined;
}

export type EngineAnswer =
  | {
      ok: true;
      search: EngineSearch;
      /** Whose price EE2 shows beside the search. Null when it has none. */
      ninja: NinjaEntry | null;
      /** What became of the pricing rules. Null or missing when no bases were sent, or when it is not known. */
      rules?: RulesOutcome | null;
    }
  | { ok: false; error: string };

export interface Engine {
  version: string;
  read(input: EngineInput): Promise<EngineAnswer>;
  dispose(): Promise<void>;
}

const TIME_LIMIT_MILLIS = 20_000;
const MAX_ANSWER_BYTES = 1024 * 1024;
/** A search has about ten levels. One that is far deeper could not be written as JSON again. */
const MAX_ANSWER_DEPTH = 50;

export const sha256Of = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

/** Fetches the published engine once. The caller disposes it. */
export async function loadEngine(store: ObjectStore): Promise<Engine> {
  const info = await getJson<EngineInfo>(store, ENGINE_POINTER);
  if (!info) throw new PublicError('no price engine was published yet');
  const bytes = await store.get(info.key);
  if (!bytes) throw new PublicError('the published price engine is missing');
  if (sha256Of(bytes) !== info.sha256) {
    throw new PublicError('the published price engine is not the one that was built');
  }
  // The real path, because the permission is for that one.
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'price-engine-')));
  const file = join(folder, 'engine.cjs');
  await writeFile(file, bytes);
  return {
    version: info.version,
    read: (input) => runEngine(file, input),
    dispose: () => rm(folder, { recursive: true, force: true }),
  };
}

/** Never throws: an engine that crashes, hangs or talks nonsense is an answer with `ok: false`. */
export async function runEngine(
  file: string,
  input: EngineInput,
  timeLimitMillis = TIME_LIMIT_MILLIS,
): Promise<EngineAnswer> {
  const output = await new Promise<string | null>((resolve) => {
    const child = spawn(process.execPath, ['--permission', `--allow-fs-read=${file}`, file], {
      env: {},
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: timeLimitMillis,
      killSignal: 'SIGKILL',
    });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) child.kill('SIGKILL');
      else chunks.push(chunk);
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? Buffer.concat(chunks).toString() : null));
    // It may end before it has read everything.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
  if (output === null) return { ok: false, error: 'Exiled Exchange 2 crashed or took too long' };
  const answer = toAnswer(output, input.bases ?? []);
  if (!answer) return { ok: false, error: 'Exiled Exchange 2 gave no usable answer' };
  // A search that may have ignored a rule gives a wrong price.
  if (answer.ok && !answer.rules && hasRules(input.bases)) {
    return { ok: false, error: 'It is not known whether the pricing rules were applied' };
  }
  return answer;
}

function toAnswer(output: string, bases: PricingBase[]): EngineAnswer | undefined {
  try {
    const answer = JSON.parse(output) as EngineAnswer;
    if (isDeeperThan(MAX_ANSWER_DEPTH, answer)) return undefined;
    if (!answer.ok) return typeof answer.error === 'string' ? answer : undefined;
    const { query, filters, unknownMods } = answer.search;
    const usable =
      typeof query === 'object' &&
      query !== null &&
      Array.isArray(filters) &&
      Array.isArray(unknownMods);
    if (!usable) return undefined;
    return {
      ok: true,
      search: { query, filters, unknownMods },
      ninja: toNinjaEntry(answer.ninja),
      rules: bases.length > 0 ? readOutcome(answer.rules, bases) : null,
    };
  } catch {
    return undefined;
  }
}

/** Null for one that is not usable: the search does not depend on it. */
function toNinjaEntry(value: unknown): NinjaEntry | null {
  const { ns, name, variant = null } = (value ?? {}) as Record<string, unknown>;
  if (typeof ns !== 'string' || typeof name !== 'string') return null;
  return variant === null || typeof variant === 'string' ? { ns, name, variant } : null;
}

const isDeeperThan = (levels: number, value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  (levels === 0 || Object.values(value).some((entry) => isDeeperThan(levels - 1, entry)));
