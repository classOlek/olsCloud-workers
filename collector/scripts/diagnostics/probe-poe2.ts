/**
 * Read-only probe of the PoE2 data sources (docs/plans/poe2-collection.md in olsCloud-dashboard).
 * Changes nothing. Run it with the ClaudeDiagnostics workflow, which sets the contact address.
 *
 *   script = scripts/diagnostics/probe-poe2.ts
 *   args   = [league]   default: the first league of poe.ninja's index
 *
 * Asks poe.ninja for its PoE2 league index and for every category we know a name for, and prints
 * how many rows each returned. One request at a time, half a second apart.
 */
import { buildUserAgent } from '../../src/config.js';
import { createFetchHttpClient } from '../../src/http/fetch-client.js';

const BASE = 'https://poe.ninja/poe2/api/economy';

const CANDIDATES: Record<string, readonly string[]> = {
  '/exchange/current/overview': [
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
  '/stash/current/item/overview': [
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
};

async function main(): Promise<void> {
  const http = createFetchHttpClient();
  const headers = { 'user-agent': buildUserAgent() };
  const get = async (path: string) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return http({ url: `${BASE}${path}`, headers });
  };

  const index = await get('/leagues');
  console.log(`leagues: HTTP ${index.status}\n${index.body.slice(0, 3000)}`);
  if (index.status !== 200) return;
  const first = (JSON.parse(index.body) as { id?: string }[])[0]?.id;
  const league = process.argv[2] ?? first;
  if (!league) throw new Error('no league to ask for');
  console.log(`\nleague: ${league}`);

  for (const [path, types] of Object.entries(CANDIDATES)) {
    // A name that cannot exist shows what an unknown category looks like.
    for (const [i, type] of [...types, 'NoSuchCategory'].entries()) {
      const query = `?league=${encodeURIComponent(league)}&type=${encodeURIComponent(type)}`;
      const res = await get(path + query);
      let rows = 'not JSON';
      try {
        const body = JSON.parse(res.body) as Record<string, unknown>;
        rows = Object.entries(body)
          .map(([key, value]) => `${key}:${Array.isArray(value) ? value.length : typeof value}`)
          .join(' ');
      } catch {
        // Reported as it is.
      }
      console.log(`${path} ${type}: HTTP ${res.status} ${res.body.length} chars, ${rows}`);
      if (i === 0) console.log(res.body.slice(0, 2500));
    }
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
