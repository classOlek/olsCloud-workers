/**
 * Does the trade site answer this runner? One request for a game's filter list, printed whole.
 * Read-only. `--poe2` asks pathofexile2.com instead of pathofexile.com.
 */
import { buildUserAgent } from '../../src/config.js';
import { createFetchHttpClient } from '../../src/http/fetch-client.js';

const site = process.argv.includes('--poe2')
  ? 'https://pathofexile2.com'
  : 'https://www.pathofexile.com';
const res = await createFetchHttpClient()({
  url: `${site}/api/trade/data/filters`,
  headers: { 'user-agent': buildUserAgent(), accept: 'application/json' },
});
console.log(`${site}: HTTP ${res.status}`, JSON.stringify(res.headers));
console.log(res.status === 200 ? res.body : res.body.slice(0, 500));
if (res.status !== 200) process.exitCode = 1;
