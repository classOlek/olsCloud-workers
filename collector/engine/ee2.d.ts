/** The part of EE2 that `entry.ts` uses, and what the builder makes. EE2 itself is not in this repository. */
declare module 'embedded-data' {
  /** By the path EE2 asks for. */
  export const texts: Record<string, string>;
  /** Base64. */
  export const binaries: Record<string, string>;
}

declare module '@/assets/data' {
  export function init(language: string): Promise<void>;
}

declare module '@/parser' {
  export interface Stat {
    /** With "#" for each number. */
    ref: string;
    /** By the kind of the mod. */
    trade: {
      ids: Record<string, string[] | undefined> | null;
      /** It names one of several things, such as a radius. The search asks for that one. */
      option?: boolean;
    };
  }
  export interface ParsedStat {
    stat: Stat;
    /** As on this item, such as "#% reduced ..." for a stat that is "#% increased ...". */
    translation: { string: string };
  }
  export interface ParsedModifier {
    /** `type` is "explicit", "fractured", "veiled" and so on, `generation` "prefix" or "suffix". */
    info: { type: string; generation?: string; name?: string };
    /** Only those that EE2 knows. */
    stats: ParsedStat[];
  }
  /** One stat with all mods that have it. */
  export interface StatCalculated {
    stat: Stat;
    type: string;
    sources: { modifier: ParsedModifier }[];
  }
  export interface ParsedItem {
    rarity?: string;
    category?: string;
    itemLevel?: number;
    isFractured?: boolean;
    isUnidentified: boolean;
    /** `refName` is the name of the base type, or of a unique. */
    info: { refName: string };
    newMods: ParsedModifier[];
    /** Always `sumStatsByModType(newMods)`. */
    statsByType: StatCalculated[];
    unknownModifiers: { text: string; type: string }[];
    rawText: string;
  }
  export function parseClipboard(text: string): {
    isErr(): this is { error: string };
    value: ParsedItem;
  };
}

declare module '@/parser/meta' {
  export const ARMOUR: Set<string | undefined>;
  export const WEAPON: Set<string | undefined>;
}

declare module '@/parser/modifiers' {
  import type { ParsedModifier, StatCalculated } from '@/parser';
  export function sumStatsByModType(mods: readonly ParsedModifier[]): StatCalculated[];
}

declare module '@/parser/stat-translations' {
  import type { ParsedStat } from '@/parser';
  export function tryParseTranslation(
    line: { string: string; unscalable: boolean },
    type: string,
    item: { itemCategory: string | undefined; itemRarity: string | undefined; refName: string },
  ): ParsedStat | undefined;
}

declare module '@/web/price-check/filters/create-stat-filters' {
  import type { ParsedItem, StatCalculated } from '@/parser';
  import type { StatFilter } from '@/web/price-check/filters/create-presets';
  export function calculatedStatToFilter(
    calc: StatCalculated,
    percent: number,
    item: ParsedItem,
  ): StatFilter;
}

declare module '@/web/price-check/filters/pseudo/item-property' {
  /** The `ref` of each stat that EE2 searches for only as a part of a finished number. */
  export const ARMOUR_STATS: Set<string>;
  export const WEAPON_STATS: Set<string>;
}

declare module '@/web/price-check/filters/create-presets' {
  import type { ParsedItem, ParsedModifier } from '@/parser';
  export interface StatFilter {
    tradeId: string[];
    /** The `ref` of its stat. */
    statRef: string;
    text: string;
    tag: string;
    disabled: boolean;
    /** The mods it was made of. */
    sources: { modifier: ParsedModifier }[];
    /** An empty string is a limit that EE2 shows as an empty field. */
    roll?: { value: number; min?: number | '' | undefined; max?: number | '' | undefined };
  }
  export interface FilterPreset {
    id: string;
    filters: object;
    stats: StatFilter[];
  }
  export function createPresets(
    item: ParsedItem,
    options: object,
  ): { presets: FilterPreset[]; active: string };
}

declare module '@/web/price-check/trends/getDetailsId' {
  import type { ParsedItem } from '@/parser';
  export function getDetailsId(
    item: ParsedItem,
  ): { ns: string; name: string; variant: string | undefined } | undefined;
}

declare module '@/web/price-check/trade/common' {
  import type { ParsedItem } from '@/parser';
  import type { StatFilter } from '@/web/price-check/filters/create-presets';
  export function apiToSatisfySearch(
    item: ParsedItem,
    stats: StatFilter[],
    filters: object,
  ): 'trade' | 'bulk';
}

declare module '@/web/price-check/trade/pathofexile-trade' {
  import type { ParsedItem } from '@/parser';
  import type { StatFilter } from '@/web/price-check/filters/create-presets';
  export function createTradeRequest(
    filters: object,
    stats: StatFilter[],
    item: ParsedItem,
  ): Record<string, unknown>;
}
