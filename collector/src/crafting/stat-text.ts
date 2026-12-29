/**
 * Turns a mod's stats into the line a player reads, with "#" for the numbers, from RePoE's
 * translation files.
 */
import type { RepoeStat, RepoeTranslation, RepoeTranslationForm } from './repoe.js';
import { withoutMarkup, type TextPart } from './trade-ids.js';

/** {0}, {0:+d} or {}. */
const PLACEHOLDER = /\{(\d*)(?::[^}]*)?\}/g;

function indexById(entries: readonly RepoeTranslation[]): Map<string, RepoeTranslation> {
  const byId = new Map<string, RepoeTranslation>();
  for (const entry of entries) {
    for (const id of entry.ids) if (!byId.has(id)) byId.set(id, entry);
  }
  return byId;
}

function template(form: RepoeTranslationForm): string {
  return form.string.replace(PLACEHOLDER, (_, digits: string) =>
    form.format[Number(digits || 0)]?.startsWith('+') ? '+#' : '#',
  );
}

const inRange = (value: number, min: number | null, max: number | null): boolean =>
  (min === null || value >= min) && (max === null || value <= max);

/**
 * PoE1's lines, exactly as they have always been built. They are saved in strategies and
 * compared with the consumers' own copies, so do not improve them here.
 */
export class Poe1StatText {
  private readonly main: Map<string, RepoeTranslation>;
  private readonly special: Map<string, RepoeTranslation>;

  /** `special` holds the texts of heist gear, relics and maps, which the main file lacks. */
  constructor(main: readonly RepoeTranslation[], special: readonly RepoeTranslation[]) {
    this.main = indexById(main);
    this.special = indexById(special);
  }

  readonly knows = (id: string): boolean => this.main.has(id) || this.special.has(id);

  line(stats: readonly RepoeStat[]): string {
    const present = new Set(stats.map((stat) => stat.id));
    const done = new Set<string>();
    const parts: string[] = [];
    for (const { id } of stats) {
      if (done.has(id)) continue;
      const entry = this.main.get(id);
      if (entry) {
        parts.push(template(pickForm(entry, present)));
        // One entry covers several stats, such as the minimum and the maximum of a damage range.
        for (const covered of entry.ids) done.add(covered);
      } else {
        parts.push(this.asTheGameTableHasIt(id));
        done.add(id);
      }
    }
    return withoutMarkup(parts.filter((part) => part !== '').join(' / '));
  }

  /**
   * These are as the game's stat table has them: always the first form, no sign, and line breaks
   * written out as a backslash and an "n".
   */
  private asTheGameTableHasIt(id: string): string {
    const text = this.special.get(id)?.English[0]?.string ?? '';
    return text.replace(/\n/g, '\\n').replace(PLACEHOLDER, '#').trim();
  }
}

/**
 * The form for a positive value ("increased", not "reduced"). A stat the mod does not have counts
 * as 0. Some entries pair a stat with a flag that rewrites the line, and that must not match then.
 */
function pickForm(entry: RepoeTranslation, present: ReadonlySet<string>): RepoeTranslationForm {
  const matches = (form: RepoeTranslationForm): boolean =>
    form.condition.every(({ min, max }, i) => {
      const id = entry.ids[i];
      return inRange(id === undefined || present.has(id) ? 1 : 0, min, max);
    });
  return entry.English.find(matches) ?? entry.English[0]!;
}

export interface Poe2Line {
  label: string;
  /** The range of the first number in the label, in the label's unit; null without a number. */
  range: { min: number; max: number } | null;
  /**
   * The parts of the label. Each has all its wordings ("reduced", "increased"), the label's own
   * first, because the trade site lists only one of them.
   */
  parts: TextPart[];
}

/** PoE2's lines: the form follows the mod's real values, so they read like the text in the game. */
export class Poe2StatText {
  private readonly files: Map<string, RepoeTranslation>[];

  /** The first file that knows a stat wins. */
  constructor(files: readonly (readonly RepoeTranslation[])[]) {
    this.files = files.map(indexById);
  }

  readonly knows = (id: string): boolean => this.files.some((file) => file.has(id));

  line(stats: readonly RepoeStat[]): Poe2Line {
    const byId = new Map(stats.map((stat) => [stat.id, stat]));
    const valueOf = (id: string): number => byId.get(id)?.max || byId.get(id)?.min || 0;
    const done = new Set<string>();
    const parts: TextPart[] = [];
    let range: Poe2Line['range'] = null;
    for (const { id } of stats) {
      // The game prints nothing for a stat that is 0.
      if (done.has(id) || valueOf(id) === 0) continue;
      const entry = this.files.find((file) => file.has(id))?.get(id);
      if (!entry) continue;
      for (const covered of entry.ids) done.add(covered);
      const form = entry.English.find((candidate) =>
        candidate.condition.every(
          ({ min, max, negated }, i) =>
            inRange(valueOf(entry.ids[i] ?? ''), min, max) !== (negated ?? false),
        ),
      );
      if (!form) continue;
      const wordings = [form, ...entry.English].map((f) => withoutMarkup(template(f)));
      parts.push({ statIds: entry.ids, wordings, range: averageRange(form, entry, byId) });
      range ??= firstRange(form, entry, byId);
    }
    const own = parts.map(({ wordings }) => wordings[0]!);
    return { label: own.filter((text) => text !== '').join(' / '), range, parts };
  }
}

function firstRange(
  form: RepoeTranslationForm,
  entry: RepoeTranslation,
  byId: ReadonlyMap<string, RepoeStat>,
): Poe2Line['range'] {
  const first = [...form.string.matchAll(PLACEHOLDER)][0];
  return first ? rangeAt(Number(first[1] || 0), form, entry, byId) : null;
}

/** Over all numbers of the text. One such as "an additional bolt" has none, but its stat has a value. */
function averageRange(
  form: RepoeTranslationForm,
  entry: RepoeTranslation,
  byId: ReadonlyMap<string, RepoeStat>,
): Poe2Line['range'] {
  const indexes = [...form.string.matchAll(PLACEHOLDER)].map(([, digits]) => Number(digits || 0));
  if (indexes.length === 0 && entry.ids.length === 1) indexes.push(0);
  const ranges = indexes.map((index) => rangeAt(index, form, entry, byId));
  if (ranges.length === 0 || !ranges.every((range) => range !== null)) return null;
  const average = (values: number[]) =>
    Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 100) / 100;
  return {
    min: average(ranges.map(({ min }) => min)),
    max: average(ranges.map(({ max }) => max)),
  };
}

function rangeAt(
  index: number,
  form: RepoeTranslationForm,
  entry: RepoeTranslation,
  byId: ReadonlyMap<string, RepoeStat>,
): Poe2Line['range'] {
  const stat = byId.get(entry.ids[index] ?? '');
  if (!stat) return null;
  const handlers = form.index_handlers[index] ?? [];
  const values = [shown(stat.min, handlers), shown(stat.max, handlers)];
  return { min: Math.min(...values), max: Math.max(...values) };
}

/** The game stores "3 per second" as 180 per minute and "20% reduced" as -20. */
function shown(value: number, handlers: readonly string[]): number {
  let result = value;
  for (const handler of handlers) {
    if (handler === 'negate') result = -result;
    else if (handler.startsWith('per_minute_to_per_second')) result /= 60;
    else if (handler.startsWith('divide_by_one_hundred')) result /= 100;
    else if (handler.startsWith('divide_by_ten')) result /= 10;
  }
  return Math.round(result * 100) / 100;
}
