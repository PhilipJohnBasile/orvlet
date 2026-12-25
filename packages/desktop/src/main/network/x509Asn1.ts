// Low-level strict ASN.1 DER reader primitives for X.509 certificate parsing
// (specs/network-proxy.md, row 3309).

export interface DerNode {
  tagClass: number;
  constructed: boolean;
  tagNumber: number;
  raw: Uint8Array;
  value: Uint8Array;
}

export interface ParsedAlgorithmIdentifier {
  oid: string;
  raw: Uint8Array;
  params?: DerNode;
}

export interface ParsedRsaPssParams {
  hashOid: string;
  maskGenOid: string;
  maskGenHashOid: string;
}

export interface ParsedDistinguishedName {
  raw: Uint8Array;
  rdns: ReadonlyArray<ReadonlyArray<{ oid: string; normalized: string }>>;
}

const MAX_DER_DEPTH = 32;
const SHA1_OID = "1.3.14.3.2.26";
const MGF1_OID = "1.2.840.113549.1.1.8";
const STRING_TAGS = new Set([12, 19, 20, 22, 26, 28, 30]);

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function distinguishedNamesEqual(
  a: ParsedDistinguishedName,
  b: ParsedDistinguishedName,
): boolean {
  if (bytesEqual(a.raw, b.raw)) return true;
  if (a.rdns.length !== b.rdns.length) return false;
  for (let i = 0; i < a.rdns.length; i += 1) {
    const left = a.rdns[i]!;
    const right = b.rdns[i]!;
    if (left.length !== right.length) return false;
    for (let j = 0; j < left.length; j += 1) {
      if (left[j]!.oid !== right[j]!.oid || left[j]!.normalized !== right[j]!.normalized) {
        return false;
      }
    }
  }
  return true;
}

export function readDerNode(
  bytes: Uint8Array,
  offset: number,
  end: number,
): { node: DerNode; nextOffset: number } {
  if (offset >= end) throw new Error("Unexpected end of DER input");
  const start = offset;
  const first = bytes[offset++]!;
  const tagClass = (first >> 6) & 0x03;
  const constructed = (first & 0x20) !== 0;
  let tagNumber = first & 0x1f;
  if (tagNumber === 0x1f) {
    tagNumber = 0;
    let firstSub = true;
    while (true) {
      if (offset >= end) throw new Error("Truncated DER high-tag number");
      const octet = bytes[offset++]!;
      if (firstSub && octet === 0x80) throw new Error("Non-minimal DER tag");
      firstSub = false;
      if (tagNumber > 0x1ffffff) throw new Error("DER tag number overflow");
      tagNumber = (tagNumber << 7) | (octet & 0x7f);
      if ((octet & 0x80) === 0) break;
    }
  }
  if (offset >= end) throw new Error("Truncated DER length");
  const lenByte = bytes[offset++]!;
  let length: number;
  if (lenByte < 0x80) {
    length = lenByte;
  } else {
    const octets = lenByte & 0x7f;
    if (octets === 0 || octets > 4 || offset + octets > end) {
      throw new Error("Invalid DER length encoding");
    }
    if (bytes[offset] === 0) throw new Error("Non-minimal DER length");
    length = 0;
    for (let i = 0; i < octets; i += 1) {
      length = length * 256 + bytes[offset++]!;
    }
    if (length < 0x80) throw new Error("Non-canonical DER long length");
  }
  const valueEnd = offset + length;
  if (valueEnd > end) throw new Error("DER value exceeds parent bounds");
  return {
    node: {
      tagClass,
      constructed,
      tagNumber,
      raw: bytes.subarray(start, valueEnd),
      value: bytes.subarray(offset, valueEnd),
    },
    nextOffset: valueEnd,
  };
}

export function parseExactDer(bytes: Uint8Array): DerNode {
  const { node, nextOffset } = readDerNode(bytes, 0, bytes.length);
  if (nextOffset !== bytes.length) throw new Error("Trailing bytes after DER node");
  return node;
}

export function readChildren(bytes: Uint8Array, depth: number): DerNode[] {
  if (depth > MAX_DER_DEPTH) throw new Error("DER nesting depth exceeded");
  const children: DerNode[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const { node, nextOffset } = readDerNode(bytes, offset, bytes.length);
    children.push(node);
    offset = nextOffset;
  }
  return children;
}

export function expectUniversal(node: DerNode, tagNumber: number, constructed: boolean): DerNode {
  if (node.tagClass !== 0 || node.tagNumber !== tagNumber || node.constructed !== constructed) {
    throw new Error(`Unexpected DER tag (${node.tagClass}:${node.tagNumber})`);
  }
  return node;
}

export function decodeOid(bytes: Uint8Array): string {
  if (bytes.length === 0) throw new Error("Empty DER OID");
  const arcs: number[] = [];
  let offset = 0;
  const readSubId = (): number => {
    let value = 0;
    let first = true;
    while (true) {
      if (offset >= bytes.length) throw new Error("Truncated DER OID arc");
      const octet = bytes[offset++]!;
      if (first && octet === 0x80) throw new Error("Non-minimal DER OID arc");
      first = false;
      if (value > 0x1fffff000000) throw new Error("DER OID arc overflow");
      value = value * 128 + (octet & 0x7f);
      if ((octet & 0x80) === 0) return value;
    }
  };
  const firstCombined = readSubId();
  if (firstCombined < 40) arcs.push(0, firstCombined);
  else if (firstCombined < 80) arcs.push(1, firstCombined - 40);
  else arcs.push(2, firstCombined - 80);
  while (offset < bytes.length) arcs.push(readSubId());
  return arcs.join(".");
}

export function decodeBoolean(node: DerNode): boolean {
  expectUniversal(node, 1, false);
  if (node.value.length !== 1) throw new Error("Invalid DER BOOLEAN length");
  return node.value[0] !== 0;
}

export function decodeNonNegativeInt(node: DerNode): number {
  expectUniversal(node, 2, false);
  const v = node.value;
  if (v.length === 0 || (v[0]! & 0x80) !== 0) throw new Error("Invalid non-negative DER INTEGER");
  if (v.length > 1 && v[0] === 0 && (v[1]! & 0x80) === 0) throw new Error("Non-minimal DER INTEGER");
  if (v.length > 6) throw new Error("DER INTEGER out of safe range");
  let result = 0;
  for (let i = 0; i < v.length; i += 1) result = result * 256 + v[i]!;
  return result;
}

export function normalizeSerialBytes(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  return bytes.subarray(start);
}

export function parseAlgorithmIdentifier(node: DerNode, depth: number): ParsedAlgorithmIdentifier {
  expectUniversal(node, 16, true);
  const children = readChildren(node.value, depth + 1);
  if (children.length < 1 || children.length > 2) throw new Error("Invalid AlgorithmIdentifier");
  const oid = decodeOid(expectUniversal(children[0]!, 6, false).value);
  return { oid, raw: node.raw, ...(children[1] ? { params: children[1] } : {}) };
}

export function parseRsaPssParams(params?: DerNode): ParsedRsaPssParams {
  let hashOid = SHA1_OID;
  let maskGenOid = MGF1_OID;
  let maskGenHashOid = SHA1_OID;
  if (!params) return { hashOid, maskGenOid, maskGenHashOid };
  expectUniversal(params, 16, true);
  let lastTag = -1;
  for (const child of readChildren(params.value, 1)) {
    if (child.tagClass !== 2 || !child.constructed || child.tagNumber <= lastTag) {
      throw new Error("Invalid RSASSA-PSS-params field");
    }
    lastTag = child.tagNumber;
    const inner = readChildren(child.value, 2);
    if (inner.length !== 1) throw new Error("Invalid RSASSA-PSS-params wrapper");
    if (child.tagNumber === 0) {
      hashOid = parseAlgorithmIdentifier(inner[0]!, 3).oid;
    } else if (child.tagNumber === 1) {
      const mgf = parseAlgorithmIdentifier(inner[0]!, 3);
      maskGenOid = mgf.oid;
      maskGenHashOid = mgf.params ? parseAlgorithmIdentifier(mgf.params, 4).oid : SHA1_OID;
    }
  }
  return { hashOid, maskGenOid, maskGenHashOid };
}

function normalizeAttributeValue(node: DerNode): string {
  if (node.tagClass === 0 && !node.constructed && STRING_TAGS.has(node.tagNumber)) {
    let text: string;
    if (node.tagNumber === 30) {
      if (node.value.length % 2 !== 0) throw new Error("Invalid BMPString");
      const chars: string[] = [];
      for (let i = 0; i < node.value.length; i += 2) {
        chars.push(String.fromCharCode((node.value[i]! << 8) | node.value[i + 1]!));
      }
      text = chars.join("");
    } else {
      text = Buffer.from(node.value).toString("utf8");
    }
    return `s:${text.trim().replace(/\s+/g, " ").toLowerCase()}`;
  }
  return `b:${Buffer.from(node.raw).toString("hex")}`;
}

export function parseDistinguishedName(node: DerNode, depth: number): ParsedDistinguishedName {
  expectUniversal(node, 16, true);
  const rdns = readChildren(node.value, depth + 1).map((rdnNode) => {
    expectUniversal(rdnNode, 17, true);
    const attrs = readChildren(rdnNode.value, depth + 2).map((atvNode) => {
      expectUniversal(atvNode, 16, true);
      const pair = readChildren(atvNode.value, depth + 3);
      if (pair.length !== 2) throw new Error("Invalid AttributeTypeAndValue");
      const oid = decodeOid(expectUniversal(pair[0]!, 6, false).value);
      return { oid, normalized: normalizeAttributeValue(pair[1]!) };
    });
    attrs.sort((a, b) => a.oid.localeCompare(b.oid) || a.normalized.localeCompare(b.normalized));
    return attrs;
  });
  return { raw: node.raw, rdns };
}
