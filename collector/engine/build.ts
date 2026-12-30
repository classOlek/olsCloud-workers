/**
 * Builds the price engine from a checkout of Exiled Exchange 2 (EE2) into one file with its data and
 * licence, and tries it on the sample items.
 *
 *   tsx engine/build.ts <EE2 checkout> <folder with items.json and stats.json of the trade site> <output.cjs>
 *
 * The workflow runs this without any secret. EE2's own code runs only with Node's permission model.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';
import { runEngine } from '../src/price-check/engine.js';
import { SAMPLES } from './samples.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const [ee2Arg, tradeDataArg, outputArg] = process.argv.slice(2);
if (!ee2Arg || !tradeDataArg || !outputArg) {
  throw new Error('usage: build.ts <EE2 checkout> <trade data folder> <output.cjs>');
}
const ee2 = realpathSync(ee2Arg);
const tradeData = resolve(tradeDataArg);
const output = resolve(outputArg);
const src = join(ee2, 'renderer/src');
const data = join(ee2, 'renderer/public/data');

/** EE2 makes these files in its own build. */
function makeIndexFiles(): void {
  execFileSync(
    process.execPath,
    [
      '--permission',
      `--allow-fs-read=${join(ee2, 'renderer')}`,
      `--allow-fs-write=${data}`,
      join(src, 'assets/make-index-files.mjs'),
    ],
    { env: {}, stdio: 'inherit' },
  );
}

/** The files that EE2 loads when it starts, by the path it asks for. */
function embeddedData(): string {
  const text = (path: string) => readFileSync(path, 'utf8');
  const texts = {
    'data/en/items.ndjson': text(join(data, 'en/items.ndjson')),
    'data/en/stats.ndjson': text(join(data, 'en/stats.ndjson')),
    'data/item-drop.json': text(join(data, 'item-drop.json')),
    // People who support EE2, for a page that is not in here.
    'data/patrons.json': '[]',
    'trade/items.json': text(join(tradeData, 'items.json')),
    'trade/stats.json': text(join(tradeData, 'stats.json')),
  };
  const binaries = Object.fromEntries(
    ['items-name', 'items-ref', 'stats-matcher', 'stats-ref'].map((name) => {
      const path = `en/${name}.index.bin`;
      return [`data/${path}`, readFileSync(join(data, path)).toString('base64')];
    }),
  );
  return `export const texts = ${JSON.stringify(texts)};\nexport const binaries = ${JSON.stringify(binaries)};`;
}

/** Puts our stand-ins in the place of what needs a window or the network. */
const standIns: Plugin = {
  name: 'stand-ins',
  setup({ onLoad, onResolve }) {
    const replace = (path: string, contents: string, resolveDir: string) => {
      statSync(path); // It fails here, and not somewhere later, when EE2 has moved it.
      const filter = new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
      onLoad({ filter }, () => ({ contents, loader: 'ts', resolveDir }));
    };
    const own = (name: string) => readFileSync(join(HERE, name), 'utf8');
    replace(join(src, 'web/Config.ts'), own('ee2-config.ts'), HERE);
    replace(join(src, 'web/background/IPC.ts'), own('ee2-ipc.ts'), HERE);
    replace(
      join(src, 'assets/client-string-loader.ts'),
      'import strings from "./client_strings.js"; export const loadClientStrings = async () => strings;',
      join(data, 'en'),
    );
    onResolve({ filter: /^embedded-data$/ }, ({ path }) => ({ path, namespace: 'embedded' }));
    onLoad({ filter: /.*/, namespace: 'embedded' }, () => ({ contents: embeddedData() }));
  },
};

async function bundle(): Promise<void> {
  const licence = readFileSync(join(ee2, 'LICENSE'), 'utf8').replaceAll('*/', '* /');
  await build({
    entryPoints: [join(HERE, 'entry.ts')],
    outfile: output,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    logLevel: 'error',
    alias: { '@': src, '@ipc': join(ee2, 'ipc') },
    nodePaths: [join(ee2, 'renderer/node_modules')],
    define: { 'import.meta.env.BASE_URL': '""', 'import.meta.vitest': 'undefined' },
    loader: { '.vue': 'empty', '.css': 'empty' },
    plugins: [standIns],
    banner: {
      js: `/*!\nExiled Exchange 2, https://github.com/Kvan7/Exiled-Exchange-2\n\n${licence}*/`,
    },
  });
}

/** Whether EE2 still reads the samples and makes a sensible search of each. */
async function trySamples(): Promise<boolean> {
  let good = true;
  for (const { name, text, bases, problem } of SAMPLES) {
    const wrong = problem(await runEngine(output, { text, league: 'Standard', bases }));
    console.log(`sample "${name}": ${wrong ?? 'good'}`);
    if (wrong !== null) good = false;
  }
  return good;
}

makeIndexFiles();
await bundle();
console.log(`built ${statSync(output).size} bytes`);
if (!(await trySamples())) {
  console.error('EE2 does not read every sample as expected, so this engine must not be used.');
  process.exitCode = 1;
}
