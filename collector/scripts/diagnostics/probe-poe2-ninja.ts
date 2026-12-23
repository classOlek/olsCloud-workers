/**
 * Read-only probe: what do poe.ninja's own API rules say about PoE2 builds and characters? Reads
 * robots.txt, the API docs page and the public PoE2 index, with the collector's own client. It
 * requests no builds and no characters. Stops at the first refusal and changes nothing.
 *
 *   script = scripts/diagnostics/probe-poe2-ninja.ts
 */
import { buildUserAgent } from '../../src/config.js';
import { createFetchHttpClient } from '../../src/http/fetch-client.js';

const PAGES = ['/robots.txt', '/docs/api', '/poe2/api/data/index-state'];
const RULES = /third.part|internal|protected|permission|not intended|undocumented|build|character/i;

const text = (html: string): string[] =>
  html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|h\d|li|div|tr|section|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '');

const http = createFetchHttpClient();
for (const path of PAGES) {
  const res = await http({
    url: `https://poe.ninja${path}`,
    headers: { 'user-agent': buildUserAgent() },
  });
  console.log(`\n=== ${path}: HTTP ${res.status}, ${res.headers['content-type'] ?? ''}`);
  if (res.status !== 200) {
    console.log('Refused: stopping here.');
    break;
  }
  if (path === '/docs/api') {
    const lines = text(res.body);
    console.log(`${lines.length} lines; the first 25, then those about access:`);
    for (const line of lines.slice(0, 25)) console.log(`| ${line.slice(0, 400)}`);
    for (const line of lines
      .slice(25)
      .filter((l) => RULES.test(l))
      .slice(0, 60)) {
      console.log(`> ${line.slice(0, 400)}`);
    }
  } else {
    console.log(res.body.slice(0, 1500));
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
