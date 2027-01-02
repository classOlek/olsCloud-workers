/**
 * Exiled Exchange 2 (EE2) without a screen: reads `{ text, league, bases }` as JSON from stdin and answers
 * with an `EngineAnswer` on stdout. It goes from the item to the search like EE2's `CheckedItem.vue`, with our
 * pricing rules in between (`apply-rules.ts`). Without `bases` there is nothing of ours in it, except that the
 * search for a waystone is written in fewer filters (`simple-waystone.ts`).
 *
 * `build.ts` bundles this file with EE2's sources and data. It runs only as `src/price-check/engine.ts`
 * starts it: without network, files or environment.
 */
import './quiet.js';
import { readFileSync } from 'node:fs';
import { binaries, texts } from 'embedded-data';
import { init } from '@/assets/data';
import { parseClipboard, type ParsedItem } from '@/parser';
import {
  createPresets,
  type FilterPreset,
  type StatFilter,
} from '@/web/price-check/filters/create-presets';
import { apiToSatisfySearch } from '@/web/price-check/trade/common';
import { createTradeRequest } from '@/web/price-check/trade/pathofexile-trade';
import { getDetailsId } from '@/web/price-check/trends/getDetailsId';
import type { EngineAnswer, EngineInput, NinjaEntry } from '../src/price-check/engine.js';
import type { RulesOutcome } from '../src/price-check/pricing-rules.js';
import { applyRules } from './apply-rules.js';
import { PRICE_CHECK_SETTINGS } from './ee2-config.js';
import { simpleWaystone } from './simple-waystone.js';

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

async function searchFor({ text, league, bases }: EngineInput): Promise<EngineAnswer> {
  await init('en');
  const parsed = parseClipboard(text);
  if (parsed.isErr()) {
    const error = PARSE_ERRORS[parsed.error.split('|')[0]!];
    return { ok: false, error: error ?? 'Exiled Exchange 2 could not read this item' };
  }
  const item = parsed.value;
  const presetOf = (read: ParsedItem) => presetFor(read, league);
  const untouched = presetOf(item);
  if (bases === undefined || bases.length === 0) return answerOf(item, untouched);
  try {
    const { stats, rules } = applyRules(item, bases, untouched, presetOf);
    return answerOf(item, untouched, { stats, rules });
  } catch {
    // Whoever sent rules takes this for a failure. A check without any must not fail because of our step.
    return answerOf(item, untouched, { stats: untouched.stats, rules: null });
  }
}

function presetFor(item: ParsedItem, league: string): FilterPreset {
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
  return presets.find((preset) => preset.id === active)!;
}

function answerOf(
  item: ParsedItem,
  { filters, stats: untouched }: FilterPreset,
  { stats, rules }: { stats: StatFilter[]; rules?: RulesOutcome | null } = { stats: untouched },
): EngineAnswer {
  // An item whose only mod is ignored is still nothing for the currency exchange.
  const isBulk = [untouched, stats].every(
    (chosen) => apiToSatisfySearch(item, chosen, filters) === 'bulk',
  );
  if (isBulk) {
    return {
      ok: false,
      error: 'This is traded on the currency exchange. Its price is on Economy → Prices',
    };
  }
  return {
    ok: true,
    search: {
      query: simpleWaystone(createTradeRequest(filters, stats, item), item),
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
    ...(rules === undefined ? {} : { rules }),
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
    return await searchFor(JSON.parse(readFileSync(0, 'utf8')) as EngineInput);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Exiled Exchange 2 failed on this item: ${reason}` };
  }
}

// EE2 leaves a timer behind, so the process has to be ended.
void answer().then((result) => {
  process.stdout.write(JSON.stringify(result), () => process.exit(0));
});
