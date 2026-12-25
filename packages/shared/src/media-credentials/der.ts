/**
 * Bounded, strict DER primitives for the certificate readers (specs/media-content-credentials.md).
 * Inputs come from untrusted files.
 */

export interface Der {
  tag: number;
  start: number;
  contentStart: number;
  end: number;
}

export class DerError extends Error {}

/**
 * Reads one DER element. Lengths must use the shortest form (DER, not BER): a certificate whose
 * encoding is not canonical is not the byte string its issuer signed.
 */
export function readDer(bytes: Uint8Array, offset: number, limit = bytes.length): Der {
  if (offset + 2 > limit) throw new DerError("Truncated DER element.");
  const tag = bytes[offset]!;
  if ((tag & 0x1f) === 0x1f) throw new DerError("Multi-byte DER tags are not supported.");
  let length = bytes[offset + 1]!;
  let contentStart = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || contentStart + count > limit) throw new DerError("Invalid DER length.");
    if (bytes[contentStart] === 0) throw new DerError("DER length is not minimally encoded.");
    length = 0;
    for (let index = 0; index < count; index += 1) length = length * 256 + bytes[contentStart + index]!;
    if (length < 0x80) throw new DerError("DER length is not minimally encoded.");
    contentStart += count;
  }
  const end = contentStart + length;
  if (end > limit) throw new DerError("DER element exceeds its container.");
  return { tag, start: offset, contentStart, end };
}

export function children(bytes: Uint8Array, parent: Der): Der[] {
  const out: Der[] = [];
  let offset = parent.contentStart;
  while (offset < parent.end) {
    const child = readDer(bytes, offset, parent.end);
    out.push(child);
    offset = child.end;
  }
  return out;
}

export function expect(element: Der | undefined, tag: number, what: string): Der {
  if (!element || element.tag !== tag) throw new DerError(`Certificate ${what} is malformed.`);
  return element;
}

export function oid(bytes: Uint8Array, element: Der): string {
  if (element.tag !== 0x06) throw new DerError("Expected a DER object identifier.");
  const content = bytes.subarray(element.contentStart, element.end);
  if (content.length === 0 || (content.at(-1)! & 0x80) !== 0) throw new DerError("Malformed DER object identifier.");
  const parts = [Math.min(2, Math.floor(content[0]! / 40)), content[0]! - Math.min(2, Math.floor(content[0]! / 40)) * 40];
  let value = 0;
  let first = true;
  for (const byte of content.subarray(1)) {
    if (first && byte === 0x80) throw new DerError("Malformed DER object identifier.");
    value = value * 128 + (byte & 0x7f);
    first = false;
    if (!(byte & 0x80)) {
      parts.push(value);
      value = 0;
      first = true;
    }
  }
  return parts.join(".");
}
