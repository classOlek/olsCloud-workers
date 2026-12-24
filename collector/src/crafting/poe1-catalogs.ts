/** PoE1's small catalog files, in the shapes that the planner and its solver read. */
import type { ModTree, Notables, TreeCluster } from './poe1-tree.js';
import type { RepoeFossils } from './repoe.js';
import { ordinal } from './text.js';
import { withoutMarkup } from './trade-ids.js';

/** GGG's passive tree export, the parts used here. */
export interface PassiveTree {
  nodes: Record<
    string,
    {
      name?: string;
      isNotable?: boolean;
      isKeystone?: boolean;
      group?: number;
      stats?: string[];
      reminderText?: string[];
    }
  >;
}

/** Cluster jewel notables are those without a place on the tree. */
export function distillNotables(tree: PassiveTree): Notables {
  const notables: Notables = {};
  for (const node of Object.values(tree.nodes)) {
    if (!(node.isNotable || node.isKeystone) || node.group !== undefined) continue;
    if (!node.name || Object.hasOwn(notables, node.name)) continue;
    notables[node.name] = {
      stats: (node.stats ?? []).map(withoutMarkup),
      reminder: (node.reminderText ?? []).map(withoutMarkup),
    };
  }
  if (Object.keys(notables).length === 0) throw new Error('the passive tree has no notables');
  return notables;
}

const FOSSIL_ID_PREFIX = 'Metadata/Items/Currency/CurrencyDelveCrafting';

/** The solver can calculate these: they only change weights and add mods. */
const SIMULATED_FOSSILS = new Set(
  (
    'Metallic Pristine Prismatic Scorched Frigid Jagged Aberrant Dense Serrated Aetheric Lucent ' +
    'Shuddering Corroded Bound Faceted Deft Fundamental'
  ).split(' '),
);

const RESONATORS = [
  { name: 'Primitive Chaotic Resonator', sockets: 1 },
  { name: 'Potent Chaotic Resonator', sockets: 2 },
  { name: 'Powerful Chaotic Resonator', sockets: 3 },
  { name: 'Prime Chaotic Resonator', sockets: 4 },
];

interface Fossil {
  name: string;
  simulated: boolean;
  tags: { tag: string; factor: number }[];
  addedMods: string[];
}

export function fossilsCatalog(source: RepoeFossils): object {
  const fossils = new Map<string, Fossil>();
  for (const [id, fossil] of Object.entries(source)) {
    if (!id.startsWith(FOSSIL_ID_PREFIX) || !fossil.name || fossils.has(fossil.name)) continue;
    const factors = new Map<string, number>();
    for (const { tag, weight } of [
      ...fossil.positive_mod_weights,
      ...fossil.negative_mod_weights,
    ]) {
      factors.set(tag, weight / 100);
    }
    fossils.set(fossil.name, {
      name: fossil.name,
      simulated: SIMULATED_FOSSILS.has(fossil.name.split(' ')[0]!),
      tags: [...factors].map(([tag, factor]) => ({ tag, factor })),
      addedMods: fossil.added_mods,
    });
  }
  const list = [...fossils.values()];
  // Either one missing would not fail the solver. It would only calculate wrong odds.
  if (!list.some((f) => f.simulated)) throw new Error('fossils.json has no fossil we can simulate');
  if (!list.some((f) => f.addedMods.length > 0)) throw new Error('no fossil adds a mod');
  return { ok: true, resonators: RESONATORS, fossils: list };
}

/** The texts of the tree alone, so that a page can name a mod without loading all of it. */
export function labelsCatalog({ tree }: ModTree): object {
  const mods = new Map<string, string>();
  const clusters = new Map<string, Omit<TreeCluster, 'tag'>>();
  for (const [group, { bases }] of Object.entries(tree)) {
    for (const base of bases) {
      if (base.cluster) {
        const { size, skill, statText } = base.cluster;
        if (statText.length === 0) throw new Error(`cluster jewel "${skill}" grants nothing`);
        clusters.set(`${group}|${base.key}`, { size, skill, statText });
      }
      for (const line of Object.values(base.pools).flat()) {
        if (line.statId !== null) mods.set(line.statId, line.label);
      }
    }
  }
  if (clusters.size === 0) throw new Error('the mod tree has no cluster jewels');
  const sorted = <T>(map: Map<string, T>): Record<string, T> =>
    Object.fromEntries([...map].sort(([a], [b]) => ordinal(a, b)));
  return { ok: true, mods: sorted(mods), clusters: sorted(clusters) };
}
