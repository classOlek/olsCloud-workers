/**
 * Exiled Exchange 2 (EE2) without a screen: reads `{ text, league }` as JSON from stdin and answers with
 * an `EngineAnswer` on stdout. It goes from the item to the search like EE2's `CheckedItem.vue`.
 *
 * `build.ts` bundles this file with EE2's sources and data. It runs only as `src/price-check/engine.ts`
 * starts it: without network, files or environment.
 */
import './quiet.js';
import { readFileSync } from 'node:fs';
import { binaries, texts } from 'embedded-data';
import { init } from '@/assets/data';
import { parseClipboard, type ParsedItem } from '@/parser';
import { createPresets, type FilterPreset } from '@/web/price-check/filters/create-presets';
import { apiToSatisfySearch } from '@/web/price-check/trade/common';
import { createTradeRequest } from '@/web/price-check/trade/pathofexile-trade';
import { getDetailsId } from '@/web/price-check/trends/getDetailsId';
import type { EngineAnswer, NinjaEntry } from '../src/price-check/engine.js';
import { PRICE_CHECK_SETTINGS } from './ee2-config.js';

/** What EE2 says went wrong is a key of its translations. */
const PARSE_ERRORS: Record<string, string> = {
  'item.unknown': 'Exiled Exchange 2 does not know this item',
  'item.wrong_language': 'The text of the item is not in English',
};

/** EE2 loads its data by `fetch`. */
globalThis.fetch = (async (url: string) => {
  const text = texts[url];
  const binary = binaries[url];
  if (text !== undefined) return new Response(text);
  if (binary !== undefined) return new Response(Buffer.from(binary, 'base64'));
  throw new Error(`${url} was not built in`);
}) as typeof fetch;

/** The place for our own changes to what EE2 chose to search for. There are none yet. */
function applyOverrides(preset: FilterPreset): FilterPreset {
  return preset;
}

async function searchFor(text: string, league: string): Promise<EngineAnswer> {
  await init('en');
  const parsed = parseClipboard(text);
  if (parsed.isErr()) {
    const error = PARSE_ERRORS[parsed.error.split('|')[0]!];
    return { ok: false, error: error ?? 'Exiled Exchange 2 could not read this item' };
  }
  const item = parsed.value;
  const { presets, active } = createPresets(item, {
    league,
    collapseListings: PRICE_CHECK_SETTINGS.collapseListings,
    activateStockFilter: PRICE_CHECK_SETTINGS.activateStockFilter,
    searchStatRange: PRICE_CHECK_SETTINGS.searchStatRange,
    useEn: false,
    currency: PRICE_CHECK_SETTINGS.defaultCurrency,
    listingType: PRICE_CHECK_SETTINGS.listingType,
    defaultAllSelected: PRICE_CHECK_SETTINGS.defaultAllSelected,
  });
  const { filters, stats } = applyOverrides(presets.find((preset) => preset.id === active)!);
  if (apiToSatisfySearch(item, stats, filters) === 'bulk') {
    return {
      ok: false,
      error: 'This is traded on the currency exchange. Its price is on Economy → Prices',
    };
  }
  return {
    ok: true,
    search: {
      query: createTradeRequest(filters, stats, item),
      filters: stats.map(({ text, tag, disabled, roll, tradeId }) => ({
        text,
        tag,
        enabled: !disabled,
        min: typeof roll?.min === 'number' ? roll.min : null,
        max: typeof roll?.max === 'number' ? roll.max : null,
        value: roll?.value ?? null,
        tradeIds: tradeId,
      })),
      unknownMods: item.unknownModifiers.map((mod) => mod.text),
    },
    ninja: ninjaEntryOf(item),
  };
}

function ninjaEntryOf(item: ParsedItem): NinjaEntry | null {
  try {
    const entry = getDetailsId(item);
    return entry ? { ns: entry.ns, name: entry.name, variant: entry.variant ?? null } : null;
  } catch {
    return null;
  }
}

async function answer(): Promise<EngineAnswer> {
  try {
    const { text, league } = JSON.parse(readFileSync(0, 'utf8')) as Record<string, string>;
    return await searchFor(text!, league!);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Exiled Exchange 2 failed on this item: ${reason}` };
  }
}

// EE2 leaves a timer behind, so the process has to be ended.
void answer().then((result) => {
  process.stdout.write(JSON.stringify(result), () => process.exit(0));
});
