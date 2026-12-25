/**
 * JUMBF (ISO/IEC 19566-5) box reader for C2PA manifest stores. Offsets refer to the manifest store
 * bytes so assertion hashes can be computed over the exact stored bytes.
 */

export interface JumbfBox {
  type: string;
  /** Offset of the box header. */
  start: number;
  /** Offset of the first payload byte (after LBox/TBox/XLBox). */
  payloadStart: number;
  /** Offset after the last byte of the box. */
  end: number;
}

export interface JumbfSuperbox {
  box: JumbfBox;
  /** Description box type UUID, lowercase hex without dashes. */
  uuid: string;
  label?: string;
  /** The description box's "requestable" toggle (bit 0). */
  requestable: boolean;
  /** Nested superboxes in order. */
  children: JumbfSuperbox[];
  /** Content boxes (not `jumb`/`jumd`) in order. */
  contents: JumbfBox[];
}

export class JumbfError extends Error {}

const MAX_BOXES = 20_000;

function fourcc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

/** Lists the boxes laid out back-to-back between `start` and `end`. */
export function readBoxes(bytes: Uint8Array, start: number, end: number): JumbfBox[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: JumbfBox[] = [];
  let offset = start;
  while (offset < end) {
    if (boxes.length >= MAX_BOXES) throw new JumbfError("Too many JUMBF boxes.");
    if (offset + 8 > end) throw new JumbfError("Truncated JUMBF box header.");
    let size = view.getUint32(offset);
    const type = fourcc(bytes, offset + 4);
    let payloadStart = offset + 8;
    if (size === 1) {
      if (offset + 16 > end) throw new JumbfError("Truncated JUMBF extended box header.");
      const large = view.getBigUint64(offset + 8);
      if (large > BigInt(end - offset)) throw new JumbfError("JUMBF box is larger than its container.");
      size = Number(large);
      payloadStart = offset + 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < payloadStart - offset || offset + size > end) throw new JumbfError("JUMBF box size is invalid.");
    boxes.push({ type, start: offset, payloadStart, end: offset + size });
    offset += size;
  }
  return boxes;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Parses one `jumb` superbox (and its descendants). */
export function readSuperbox(bytes: Uint8Array, box: JumbfBox, depth = 0): JumbfSuperbox {
  if (depth > 32) throw new JumbfError("JUMBF nesting is too deep.");
  if (box.type !== "jumb") throw new JumbfError(`Expected a JUMBF superbox, found "${box.type}".`);
  const inner = readBoxes(bytes, box.payloadStart, box.end);
  const description = inner[0];
  if (!description || description.type !== "jumd") throw new JumbfError("JUMBF superbox has no description box.");
  if (description.end - description.payloadStart < 17) throw new JumbfError("JUMBF description box is too short.");
  const uuid = hex(bytes.subarray(description.payloadStart, description.payloadStart + 16));
  const toggles = bytes[description.payloadStart + 16]!;
  let label: string | undefined;
  let cursor = description.payloadStart + 17;
  if (toggles & 0x02) {
    const labelStart = cursor;
    let labelEnd = labelStart;
    while (labelEnd < description.end && bytes[labelEnd] !== 0) labelEnd += 1;
    if (labelEnd >= description.end) throw new JumbfError("JUMBF label is not terminated.");
    label = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(labelStart, labelEnd));
    cursor = labelEnd + 1;
  }
  // The optional fields the toggles declare (ISO/IEC 19566-5): a 4-byte ID, a 32-byte signature and
  // a private box. A description that declares fields it does not contain is malformed, as the
  // official C2PA reader treats it, not something to skip over.
  if (toggles & 0x04) cursor += 4;
  if (toggles & 0x08) cursor += 32;
  if (cursor > description.end) throw new JumbfError("JUMBF description box is shorter than its fields.");
  if (toggles & 0x10) {
    const [privateBox] = cursor < description.end ? readBoxes(bytes, cursor, description.end) : [];
    if (!privateBox) throw new JumbfError("JUMBF description box declares a private box it does not contain.");
  }
  const children: JumbfSuperbox[] = [];
  const contents: JumbfBox[] = [];
  for (const child of inner.slice(1)) {
    if (child.type === "jumb") children.push(readSuperbox(bytes, child, depth + 1));
    else contents.push(child);
  }
  return { box, uuid, ...(label !== undefined ? { label } : {}), requestable: (toggles & 0x01) !== 0, children, contents };
}

/** C2PA JUMBF type UUIDs (the first four bytes spell the C2PA type). */
export const C2PA_UUID = {
  manifestStore: "6332706100110010800000aa00389b71", // c2pa
  manifest: "63326d6100110010800000aa00389b71", // c2ma
  updateManifest: "6332756d00110010800000aa00389b71", // c2um
  assertionStore: "6332617300110010800000aa00389b71", // c2as
  claim: "6332636c00110010800000aa00389b71", // c2cl
  signature: "6332637300110010800000aa00389b71", // c2cs
} as const;

/** The payload of a superbox without its own header: the bytes C2PA hashed URIs cover. */
export function superboxHashedBytes(bytes: Uint8Array, superbox: JumbfSuperbox): Uint8Array {
  return bytes.subarray(superbox.box.payloadStart, superbox.box.end);
}

export function boxPayload(bytes: Uint8Array, box: JumbfBox): Uint8Array {
  return bytes.subarray(box.payloadStart, box.end);
}
