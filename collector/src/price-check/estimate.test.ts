import type { EconomySnapshotFile } from '@classolek/shared';
import { describe, expect, it } from 'vitest';
import { estimateOf } from './estimate.js';
import { ratesOf } from './price.js';

const core = { primary: 'divine', rates: { exalted: 358.7, chaos: 17.38 } };
/** In the shape poe.ninja had on 2026-12-29. */
const FILE = {
  categories: {
    exchange: {
      Currency: { core, lines: [], items: [] },
      Runes: {
        core,
        items: [{ id: 'iron-rune', name: 'Iron Rune' }],
        lines: [{ id: 'iron-rune', primaryValue: 0.01 }],
      },
    },
    stashItem: {
      UniqueWeapons: {
        core,
        lines: [
          { name: "Runeseeker's Call", baseType: 'Runemastered Runic Fork', primaryValue: 358.1 },
          { name: "Runeseeker's Call", baseType: 'Runic Fork', primaryValue: 349 },
        ],
      },
      UniqueSanctumRelics: {
        core,
        lines: [{ name: 'The Last Flame', baseType: 'Incense Relic', primaryValue: 20 }],
      },
      UniqueFlasks: {
        core,
        lines: [{ name: 'Blood of the Warrior', baseType: 'Ultimate Life Flask', primaryValue: 3 }],
      },
      PrecursorTablets: {
        core,
        lines: ['Normal', 'Rare', 'Magic'].map((variant, i) => ({
          name: 'Abyss Tablet',
          baseType: 'Abyss Tablet',
          variant,
          primaryValue: i + 1,
        })),
      },
    },
  },
} as unknown as EconomySnapshotFile;

const estimate = (ns: string, name: string, variant: string | null = null, file = FILE) =>
  estimateOf({ ns, name, variant }, file, ratesOf(file));

describe('estimateOf', () => {
  it('finds uniques by their base, tablets by their rarity and the rest by the name', () => {
    const divine = (amount: number) => ({ amount, currency: 'divine' });
    expect(estimate('UNIQUE', "Runeseeker's Call", 'Runic Fork')).toEqual(divine(349));
    expect(estimate('UNIQUE', 'The Last Flame', 'Relic')).toEqual(divine(20));
    expect(estimate('UNIQUE', 'Blood of the Warrior')).toEqual(divine(3));
    expect(estimate('ITEM', 'Abyss Tablet', 'Magic')).toEqual(divine(3));
    expect(estimate('ITEM', 'Iron Rune')).toEqual({ amount: 4, currency: 'exalted' });
  });

  it('has none for what poe.ninja does not have', () => {
    expect(estimate('UNIQUE', "Runeseeker's Call", 'Wand')).toBeNull();
    expect(estimate('ITEM', "Runeseeker's Call")).toBeNull();
    expect(estimate('ITEM', 'Rider Bow')).toBeNull();
    expect(estimate('ITEM', 'Waystone (Tier 14)', 'T14, Gen-18')).toBeNull();
    expect(estimateOf(null, FILE, new Map())).toBeNull();
    expect(estimateOf({ ns: 'ITEM', name: 'x', variant: null }, null, new Map())).toBeNull();
  });

  it('keeps the currency of the file without rates, and survives another shape', () => {
    expect(estimateOf({ ns: 'ITEM', name: 'Iron Rune', variant: null }, FILE, new Map())).toEqual({
      amount: 0.01,
      currency: 'divine',
    });
    for (const categories of [{}, { stashItem: { A: null } }, { exchange: { A: { items: 1 } } }]) {
      const file = { categories } as unknown as EconomySnapshotFile;
      expect(estimate('ITEM', 'Iron Rune', null, file)).toBeNull();
    }
  });
});
