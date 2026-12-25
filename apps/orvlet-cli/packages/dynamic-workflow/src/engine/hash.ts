/**
 * Safety within the package: FNV-1a (32-bit) for canonical JSON hashing.
 * No need for node:crypto—src/ stays clean and portable; the hash is only for replay defense consistency checks
 * (not for cryptographic purposes; low collision resistance requirements; determinism and portability are the focus).
 */

/**
 * Canonical JSON setting: object keys in code point order, thus giving the same value a stable byte sequence.
 * Only JSON values used by covered host calls are handled (string/number/boolean/null/array/plain object).
 * undefined / functions are not JSON values and should not appear on this path; when encountered, they are coerced to "null" to maintain full functionality.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    // Basic types: delegated to JSON.stringify (numbers/booleans/strings; undefined/functions return null).
    const s = JSON.stringify(value);
    return s === undefined ? "null" : s;
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const v = obj[key];
    // skip undefined Members, and JSON.stringify The object is consistent.
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${parts.join(",")}}`;
}

/** FNV-1a 32 Mr. Hach, the output 8 Sixteen edition of the string. */
export function fnv1a(input: string): string {
  // FNV offset basis / prime (32 and use Math.imul guaranteed 32 The way to turn around.
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i) & 0xff;
    // High-bit bytes are also included, avoiding the distinction of the loss of multi-bit characters only by the low-bit byte.
    hash ^= (input.charCodeAt(i) >> 8) & 0xff;
    hash = Math.imul(hash, 0x01000193);
  }
  // Turn no sign and add zero 8 The 16th system.
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Calculate one host Calling input defence hash: against standardization JSON take FNV-1a. */
export function inputHash(value: unknown): string {
  return fnv1a(canonicalJson(value));
}
