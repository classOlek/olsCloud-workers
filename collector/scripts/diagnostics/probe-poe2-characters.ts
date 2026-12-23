/**
 * Read-only probe: do the public website endpoints the PoE1 collector uses, or their PoE2
 * counterparts, answer for PoE2 without a login? Changes nothing.
 *
 *   script = scripts/diagnostics/probe-poe2-characters.ts
 *   args   = [league]   a league that exists in PoE2 only, so that PoE1 data cannot pass for it
 *
 * About ten requests, two seconds apart. Stops at the first rate limit or challenge. Prints the
 * shape of an answer, never the name of an account or a character.
 */
import { buildUserAgent } from '../../src/config.js';
import { createFetchHttpClient } from '../../src/http/fetch-client.js';
import { classifyResponse } from '../../src/sources/classify.js';

const SITE = 'https://www.pathofexile.com';
const PERSONAL = new Set([
  'name',
  'id',
  'uuid',
  'twitch',
  'accountName',
  'guild',
  'lastCharacterName',
]);

/** The structure of a value: first element of lists, short strings, personal fields hidden. */
function shape(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) {
    return value.length === 0 ? [] : [`${value.length} x`, shape(value[0], depth + 1)];
  }
  if (typeof value === 'object' && value !== null) {
    if (depth > 4) return '{…}';
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [
        key,
        PERSONAL.has(key) && typeof inner !== 'object' ? '<hidden>' : shape(inner, depth + 1),
      ]),
    );
  }
  return typeof value === 'string' ? value.slice(0, 60) : value;
}

interface Entry {
  public?: boolean;
  account?: { name?: string };
  character?: { name?: string };
}

async function main(): Promise<void> {
  const league = process.argv.slice(2).join(' ') || 'Conquerors of Wraeclast';
  const http = createFetchHttpClient();
  const headers = { 'user-agent': buildUserAgent() };

  const get = async (label: string, url: string): Promise<unknown> => {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const res = await http({ url, headers });
    const category = classifyResponse(res);
    const type = res.headers['content-type'] ?? '';
    console.log(
      `\n=== ${label}: HTTP ${res.status} ${category.tag}, ${type}, ${res.body.length} chars`,
    );
    for (const [key, value] of Object.entries(res.headers)) {
      if (key.startsWith('x-rate-limit')) console.log(`  ${key}: ${value}`);
    }
    if (category.tag === 'rate_limited' || category.tag === 'challenge') {
      throw new Error(`stopped: ${category.tag}`);
    }
    if (category.tag !== 'json') return undefined;
    console.log(JSON.stringify(shape(category.data)).slice(0, 5000));
    return category.data;
  };

  const id = encodeURIComponent(league);
  const legacy = await get(
    'ladder, PoE1 endpoint',
    `${SITE}/api/ladders?id=${id}&realm=poe2&limit=20`,
  );
  const own = await get(
    'ladder, PoE2 website',
    `https://pathofexile2.com/internal-api/content/game-ladder/id/${id}`,
  );

  const entriesOf = (data: unknown): Entry[] => {
    const body = data as
      { entries?: Entry[]; context?: { ladder?: { entries?: Entry[] } } } | undefined;
    return body?.entries ?? body?.context?.ladder?.entries ?? [];
  };
  const entries = [...entriesOf(own), ...entriesOf(legacy)].filter(
    (entry) => entry.account?.name && entry.character?.name,
  );
  console.log(`\nentries: ${entries.length}, public: ${entries.filter((e) => e.public).length}`);

  const [first] = entries.filter((entry) => entry.public);
  if (!first) return;
  console.log(JSON.stringify(shape(first)));
  const account = first.account!.name!;
  const character = first.character!.name!;
  const ask = (endpoint: string, params: Record<string, string>) =>
    get(
      `${endpoint} (${Object.keys(params).join(', ')})`,
      `${SITE}/character-window/${endpoint}?${new URLSearchParams(params).toString()}`,
    );
  await ask('get-items', { accountName: account, character, realm: 'poe2' });
  await ask('get-passive-skills', { accountName: account, character, realm: 'poe2' });

  // Controls: which games does the account's own list cover, and does a character from it work?
  type Listed = { name?: string; realm?: string };
  for (const extra of [{ realm: 'poe2' }, {}]) {
    const data = await ask('get-characters', { accountName: account, ...extra });
    const list = Array.isArray(data) ? (data as Listed[]) : [];
    const realms = list.map((entry) => entry.realm ?? 'none');
    const tally = [...new Set(realms)].map((r) => `${r}: ${realms.filter((x) => x === r).length}`);
    const found = list.some((entry) => entry.name === character);
    console.log(`realms: ${tally.join(', ')}; the PoE2 character is in the list: ${found}`);
    const known = list.find((entry) => entry.realm === 'pc')?.name;
    if (known && !('realm' in extra)) {
      await ask('get-items', { accountName: account, character: known });
      await ask('get-items', { accountName: account, character: known, realm: 'poe2' });
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
