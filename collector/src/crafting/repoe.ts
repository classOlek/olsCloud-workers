/** The parts of RePoE's files that the crafting data is built from. */

export interface RepoeStat {
  id: string;
  min: number;
  max: number;
}

export interface RepoeMod {
  domain: string;
  generation_type: string;
  groups: string[];
  implicit_tags: string[];
  name: string;
  required_level: number;
  /** The first entry whose tag the item has decides. */
  spawn_weights: { tag: string; weight: number }[];
  /** An item with this mod has these tags too. */
  adds_tags: string[];
  /** Mods of one type are the tiers of one thing. */
  type: string;
  stats: RepoeStat[];
  /** The mod as the game prints it; null when it prints nothing. */
  text: string | null;
}
export type RepoeMods = Record<string, RepoeMod>;

export interface RepoeBaseItem {
  item_class: string;
  name: string;
  /** Names of mods. */
  implicits: string[];
  release_state: string;
  tags: string[];
  visual_identity: { dds_file: string } | null;
}
export type RepoeBaseItems = Record<string, RepoeBaseItem>;

/**
 * Item class -> tag signature -> the bases with these tags and what can roll on them:
 * pool -> mod group -> mod -> number. The number is the spawn weight in PoE1, but the required
 * level in PoE2.
 */
export type RepoeModsByBase = Record<
  string,
  Record<string, { bases: string[]; mods: Record<string, Record<string, Record<string, number>>> }>
>;

export interface RepoeTranslationForm {
  condition: { min: number | null; max: number | null; negated: boolean | null }[];
  format: string[];
  index_handlers: string[][];
  string: string;
}

export interface RepoeTranslation {
  ids: string[];
  English: RepoeTranslationForm[];
}

export type RepoeClusterJewels = Record<
  string,
  { name: string; passive_skills: { name: string; tag: string; stat_text: string[] }[] }
>;

export type RepoeFossils = Record<
  string,
  {
    name: string;
    added_mods: string[];
    positive_mod_weights: { tag: string; weight: number }[];
    negative_mod_weights: { tag: string; weight: number }[];
  }
>;

export type RepoeUniques = Record<string, { visual_identity: { dds_file: string } | null }>;
