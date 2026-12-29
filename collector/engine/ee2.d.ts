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
  export interface ParsedItem {
    unknownModifiers: { text: string }[];
  }
  export function parseClipboard(text: string): {
    isErr(): this is { error: string };
    value: ParsedItem;
  };
}

declare module '@/web/price-check/filters/create-presets' {
  import type { ParsedItem } from '@/parser';
  export interface StatFilter {
    tradeId: string[];
    text: string;
    tag: string;
    disabled: boolean;
    /** An empty string is a limit that EE2 shows as an empty field. */
    roll?: { value: number; min?: number | ''; max?: number | '' };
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
