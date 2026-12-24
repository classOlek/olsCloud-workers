/** Ordering and naming exactly as the C# original had them, so that both build the same bytes. */

export const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** .NET's OrdinalIgnoreCase: compares upper-cased characters, one by one. */
export const ordinalIgnoreCase = (a: string, b: string): number => ordinal(upper(a), upper(b));

function upper(text: string): string {
  // A character whose upper case is longer ("ß") stays as it is in .NET.
  return text.replace(/[^A-Z]/g, (ch) => {
    const up = ch.toUpperCase();
    return up.length === 1 ? up : ch;
  });
}

export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** "LifeFlask" -> "Life Flask". Class names that have spaces already stay as they are. */
export const spacedClass = (itemClass: string): string =>
  itemClass.replace(/([^\sA-Z])([A-Z])/g, '$1 $2');
