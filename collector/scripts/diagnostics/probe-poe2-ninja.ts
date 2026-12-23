/**
 * Read-only probe: does poe.ninja give one PoE2 ladder character to the collector's own, identified
 * client? Four requests at most, two seconds apart. Stops at the first refusal, tries no other way
 * in, and changes nothing. Prints the shape of an answer, never the name of an account or character.
 *
 *   script = scripts/diagnostics/probe-poe2-ninja.ts
 *   args   = [league]
 */
import { buildUserAgent } from '../../src/config.js';
import { createFetchHttpClient } from '../../src/http/fetch-client.js';
import { Poe2LadderSource } from '../../src/sources/poe2-website.js';

const league = process.argv.slice(2).join(' ') || 'Conquerors of Wraeclast';
const http = createFetchHttpClient();
const userAgent = buildUserAgent();

/** The body of a 200, or `undefined` after a refusal. */
async function get(label: string, path: string): Promise<string | undefined> {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const res = await http({ url: `https://poe.ninja${path}`, headers: { 'user-agent': userAgent } });
  const type = res.headers['content-type'] ?? '';
  console.log(`\n=== ${label}: HTTP ${res.status}, ${type}, ${res.body.length} chars`);
  const mitigated = res.headers['cf-mitigated'];
  if (mitigated) console.log(`cf-mitigated: ${mitigated}`);
  if (res.status === 200) return res.body;
  if (!type.includes('html')) console.log(res.body.slice(0, 300));
  console.log('Refused: stopping here.');
  return undefined;
}

interface IndexState {
  snapshotVersions?: { url?: string; name?: string; version?: string; snapshotName?: string }[];
}

async function main(): Promise<void> {
  const indexText = await get('index', '/poe2/api/data/index-state');
  if (indexText === undefined) return;
  // The index holds leagues and snapshots only, no players.
  for (const [key, value] of Object.entries(JSON.parse(indexText) as Record<string, unknown>)) {
    console.log(`${key}: ${JSON.stringify(value).slice(0, 900)}`);
  }
  const versions = (JSON.parse(indexText) as IndexState).snapshotVersions ?? [];
  console.log(JSON.stringify(versions).slice(0, 1200));
  const snapshot = versions.find((v) => v.name === league) ?? versions[0];
  if (!snapshot?.version || !snapshot.snapshotName) return console.log('No snapshot listed.');
  const base = `/poe2/api/builds/${encodeURIComponent(snapshot.version)}`;
  const overview = encodeURIComponent(snapshot.snapshotName);

  if ((await get('builds list', `${base}/search?overview=${overview}`)) === undefined) return;

  const ladder = await new Poe2LadderSource(http, { userAgent }).fetchPage({
    league,
    offset: 0,
    limit: 1,
  });
  if (ladder.result.kind !== 'ok') return console.log(`ladder: ${ladder.result.kind}`);
  const [first] = ladder.result.entries;
  if (!first) return console.log('The ladder is empty.');
  const query = new URLSearchParams({
    account: first.account.replace('#', '-'),
    name: first.character,
    overview: snapshot.snapshotName,
    timeMachine: '',
  });
  const character = await get('one character', `${base}/character?${query.toString()}`);
  if (character === undefined) return;
  const parsed = JSON.parse(character) as Record<string, unknown>;
  for (const [key, value] of Object.entries(parsed)) {
    const size = Array.isArray(value) ? `${value.length} x` : typeof value;
    console.log(`${key}: ${size}`);
  }
}

await main();
