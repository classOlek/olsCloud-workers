import { expect, it } from 'vitest';
import { statEnumName } from './stat-name.js';

it.each([
  ['base_maximum_life', 'BaseMaximumLife'],
  ['base_cold_damage_resistance_%', 'BaseColdDamageResistancePct'],
  ['physical_damage_+%', 'PhysicalDamagePosPct'],
])('%s -> %s', (id, name) => {
  expect(statEnumName(id)).toBe(name);
});
