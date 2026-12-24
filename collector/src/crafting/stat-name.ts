/**
 * The game's stat id as the bots name it: a member of DreamPoeBot's enum `StatTypeGGG`. The bots
 * match an item's mods by these names, so a wrong one is a mod nobody ever finds.
 *
 * The enum is generated from the ids: `%`, `+` and `-` become the words Pct, Pos and Neg, then every
 * word gets a capital as .NET's `ToTitleCase` does it. That keeps words that are all capitals and
 * also capitalises a letter after a digit. Checked on 2026-12-24 against all 9,428 ids of the PoE1
 * dump, and against DreamPoeBot2's enum for every stat the PoE2 pools use.
 */
export function statEnumName(id: string): string {
  return id
    .replace(/%/g, '_pct_')
    .replace(/\+/g, '_pos_')
    .replace(/-/g, '_neg_')
    .split('_')
    .map(titleCase)
    .join('');
}

function titleCase(word: string): string {
  if (word.length > 1 && word === word.toUpperCase()) return word;
  return word.toLowerCase().replace(/(^|\d)([a-z])/g, (_, before: string, ch: string) => {
    return before + ch.toUpperCase();
  });
}
