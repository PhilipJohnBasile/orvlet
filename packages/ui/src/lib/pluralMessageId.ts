/**
 * The message catalog has no ICU plural rules. Countable messages use `<base>.one` and
 * `<base>.other` keys, and English picks `.one` only for exactly 1.
 */
export function pluralMessageId(base: string, count: number): string {
  return `${base}.${count === 1 ? "one" : "other"}`;
}
