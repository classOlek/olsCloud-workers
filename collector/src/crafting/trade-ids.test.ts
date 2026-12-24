import { describe, expect, it } from 'vitest';
import { tradeIdFinder, tradeStatNumber } from './trade-ids.js';

const explicit = (entries: [number | string, string][]) => ({
  result: [
    { id: 'explicit', entries: entries.map(([id, text]) => ({ id: `explicit.stat_${id}`, text })) },
  ],
});

describe('trade stat ids', () => {
  // Ids from the trade sites' own lists.
  it.each([
    [['local_base_physical_damage_reduction_rating'], 3484657501],
    [['local_physical_damage_reduction_rating_+%'], 1062208444],
    [['physical_damage_reduction_rating_+%'], 2866361420],
    [['local_energy_shield'], 4052037485],
    [['local_attack_speed_+%'], 210067635],
    [['base_spirit_from_equipment'], 3981240776],
  ])('numbers %s like the site', (statIds, number) => {
    expect(tradeStatNumber(statIds)).toBe(number);
  });

  it('tells a local stat from a global one with the same text', () => {
    const find = tradeIdFinder(
      explicit([
        [2866361420, '#% increased Armour'],
        [1062208444, '#% increased Armour (Local)'],
      ]),
    );
    const wordings = ['#% increased Armour'];
    expect(find([{ statIds: ['local_physical_damage_reduction_rating_+%'], wordings }])).toEqual([
      'explicit.stat_1062208444',
    ]);
    expect(find([{ statIds: ['physical_damage_reduction_rating_+%'], wordings }])).toEqual([
      'explicit.stat_2866361420',
    ]);
  });

  it('falls back to any wording of the text, and leaves out what the site lacks', () => {
    const find = tradeIdFinder(explicit([['x', '#% increased Reservation']]));
    const reduced = ['#% reduced Reservation', '#% increased Reservation'];
    expect(
      find([
        { statIds: ['a'], wordings: reduced },
        { statIds: ['b'], wordings: ['Unknown'] },
      ]),
    ).toEqual(['explicit.stat_x']);
  });
});
