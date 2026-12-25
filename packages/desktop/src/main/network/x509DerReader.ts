// X.509 TBSCertificate and extension DER decoders built on x509Asn1
// (specs/network-proxy.md, row 3309).

import {
  bytesEqual,
  decodeBoolean,
  decodeNonNegativeInt,
  decodeOid,
  expectUniversal,
  normalizeSerialBytes,
  parseAlgorithmIdentifier,
  parseDistinguishedName,
  parseExactDer,
  readChildren,
  type DerNode,
  type ParsedAlgorithmIdentifier,
  type ParsedDistinguishedName,
} from "./x509Asn1.js";

export interface ParsedBasicConstraints {
  cA: boolean;
  pathLenConstraint?: number;
}

export interface ParsedKeyUsage {
  digitalSignature: boolean;
  keyEncipherment: boolean;
  keyAgreement: boolean;
  keyCertSign: boolean;
}

export type ParsedGeneralName =
  | { type: 2; value: string }
  | { type: 7; bytes: Uint8Array }
  | { type: 4; name: ParsedDistinguishedName }
  | { type: number };

export interface ParsedNameConstraints {
  permitted: ParsedGeneralName[];
  excluded: ParsedGeneralName[];
}

export interface ParsedAuthorityKeyIdentifier {
  keyIdentifier?: Uint8Array;
  authorityCertIssuerDirs?: ParsedDistinguishedName[];
  authorityCertSerialNumber?: Uint8Array;
}

export interface ParsedExtensionSummary {
  oid: string;
  critical: boolean;
}

export interface ParsedX509Details {
  version: number;
  serialNumber: Uint8Array;
  signatureAlgorithm: ParsedAlgorithmIdentifier;
  issuer: ParsedDistinguishedName;
  subject: ParsedDistinguishedName;
  extensions: ParsedExtensionSummary[];
  basicConstraints?: ParsedBasicConstraints;
  keyUsage?: ParsedKeyUsage;
  extKeyUsage?: string[];
  subjectAltNames?: ParsedGeneralName[];
  nameConstraints?: ParsedNameConstraints;
  subjectKeyIdentifier?: Uint8Array;
  authorityKeyIdentifier?: ParsedAuthorityKeyIdentifier;
}

const OID_SKI = "2.5.29.14";
const OID_KEY_USAGE = "2.5.29.15";
const OID_SAN = "2.5.29.17";
const OID_BASIC_CONSTRAINTS = "2.5.29.19";
const OID_NAME_CONSTRAINTS = "2.5.29.30";
const OID_CRL_DP = "2.5.29.31";
const OID_CERT_POLICIES = "2.5.29.32";
const OID_AKI = "2.5.29.35";
const OID_EKU = "2.5.29.37";
const OID_AIA = "1.3.6.1.5.5.7.1.1";

function parseGeneralName(node: DerNode, depth: number, ipRange: boolean): ParsedGeneralName {
  if (node.tagClass !== 2) throw new Error("GeneralName must be context-specific");
  if (node.tagNumber === 2) {
    if (node.constructed) throw new Error("dNSName must be primitive");
    for (let i = 0; i < node.value.length; i += 1) {
      const byte = node.value[i]!;
      if (byte < 0x20 || byte > 0x7e) throw new Error("Invalid IA5String character in dNSName");
    }
    return { type: 2, value: Buffer.from(node.value).toString("ascii") };
  }
  if (node.tagNumber === 7) {
    if (node.constructed) throw new Error("iPAddress must be primitive");
    const len = node.value.length;
    const validLen = ipRange ? len === 8 || len === 32 : len === 4 || len === 16;
    if (!validLen) throw new Error("Invalid iPAddress length");
    return { type: 7, bytes: new Uint8Array(node.value) };
  }
  if (node.tagNumber === 4) {
    if (!node.constructed) throw new Error("directoryName must be explicit constructed");
    const inner = readChildren(node.value, depth + 1);
    if (inner.length !== 1) throw new Error("Invalid directoryName wrapper");
    return { type: 4, name: parseDistinguishedName(inner[0]!, depth + 2) };
  }
  return { type: node.tagNumber };
}

function parseBasicConstraints(bytes: Uint8Array): ParsedBasicConstraints {
  const seq = expectUniversal(parseExactDer(bytes), 16, true);
  const children = readChildren(seq.value, 1);
  if (children.length > 2) throw new Error("Too many fields in BasicConstraints");
  let idx = 0;
  let cA = false;
  let pathLenConstraint: number | undefined;
  if (idx < children.length && children[idx]!.tagClass === 0 && children[idx]!.tagNumber === 1) {
    cA = decodeBoolean(children[idx++]!);
  }
  if (idx < children.length && children[idx]!.tagClass === 0 && children[idx]!.tagNumber === 2) {
    pathLenConstraint = decodeNonNegativeInt(children[idx++]!);
  }
  if (idx !== children.length) throw new Error("Unexpected field in BasicConstraints");
  if (!cA && pathLenConstraint !== undefined) {
    throw new Error("pathLenConstraint set when cA is false");
  }
  return { cA, ...(pathLenConstraint !== undefined ? { pathLenConstraint } : {}) };
}

function parseKeyUsage(bytes: Uint8Array): ParsedKeyUsage {
  const bitString = expectUniversal(parseExactDer(bytes), 3, false);
  const v = bitString.value;
  if (v.length < 2 || v.length > 3) throw new Error("Invalid KeyUsage BIT STRING length");
  const unusedBits = v[0]!;
  if (unusedBits > 7) throw new Error("Invalid BIT STRING unused bits");
  const bits = v.subarray(1);
  if ((bits[bits.length - 1]! & ((1 << unusedBits) - 1)) !== 0) {
    throw new Error("Non-zero padding bits in KeyUsage");
  }
  if (bits.length === 2 && (bits[1]! & 0x7f) !== 0) {
    throw new Error("Undefined KeyUsage bits set");
  }
  const b0 = bits[0]!;
  const b1 = bits.length === 2 ? bits[1]! : 0;
  if (b0 === 0 && b1 === 0) throw new Error("Empty KeyUsage bitmask");
  const encipherOnly = (b0 & 0x01) !== 0;
  const decipherOnly = (b1 & 0x80) !== 0;
  const keyAgreement = (b0 & 0x08) !== 0;
  if ((encipherOnly || decipherOnly) && !keyAgreement) {
    throw new Error("encipherOnly/decipherOnly requires keyAgreement");
  }
  return {
    digitalSignature: (b0 & 0x80) !== 0,
    keyEncipherment: (b0 & 0x20) !== 0,
    keyAgreement,
    keyCertSign: (b0 & 0x04) !== 0,
  };
}

function parseExtKeyUsage(bytes: Uint8Array): string[] {
  const seq = expectUniversal(parseExactDer(bytes), 16, true);
  const children = readChildren(seq.value, 1);
  if (children.length === 0) throw new Error("Empty ExtendedKeyUsage");
  return children.map((child) => decodeOid(expectUniversal(child, 6, false).value));
}

function parseSubjectAltName(bytes: Uint8Array): ParsedGeneralName[] {
  const seq = expectUniversal(parseExactDer(bytes), 16, true);
  const children = readChildren(seq.value, 1);
  if (children.length === 0) throw new Error("Empty SubjectAltName");
  return children.map((child) => parseGeneralName(child, 2, false));
}

function parseSubtrees(node: DerNode): ParsedGeneralName[] {
  if (!node.constructed) throw new Error("GeneralSubtrees must be constructed");
  const items = readChildren(node.value, 2);
  if (items.length === 0) throw new Error("Empty GeneralSubtrees");
  return items.map((subtreeNode) => {
    expectUniversal(subtreeNode, 16, true);
    const fields = readChildren(subtreeNode.value, 3);
    if (fields.length === 0 || fields.length > 3) throw new Error("Invalid GeneralSubtree");
    const base = parseGeneralName(fields[0]!, 4, true);
    for (let i = 1; i < fields.length; i += 1) {
      const f = fields[i]!;
      if (f.tagClass !== 2 || f.constructed) throw new Error("Invalid GeneralSubtree distance");
      if (f.tagNumber === 0) {
        if (f.value.length !== 1 || f.value[0] !== 0) {
          throw new Error("Non-zero NameConstraints minimum is unsupported");
        }
      } else {
        throw new Error("NameConstraints maximum or unknown field is unsupported");
      }
    }
    return base;
  });
}

function parseNameConstraints(bytes: Uint8Array): ParsedNameConstraints {
  const seq = expectUniversal(parseExactDer(bytes), 16, true);
  const children = readChildren(seq.value, 1);
  if (children.length === 0 || children.length > 2) throw new Error("Invalid NameConstraints");
  let permitted: ParsedGeneralName[] = [];
  let excluded: ParsedGeneralName[] = [];
  let sawPermitted = false;
  let sawExcluded = false;
  for (const child of children) {
    if (child.tagClass !== 2) throw new Error("Unexpected NameConstraints field");
    if (child.tagNumber === 0 && !sawPermitted && !sawExcluded) {
      sawPermitted = true;
      permitted = parseSubtrees(child);
    } else if (child.tagNumber === 1 && !sawExcluded) {
      sawExcluded = true;
      excluded = parseSubtrees(child);
    } else {
      throw new Error("Malformed NameConstraints subtree ordering");
    }
  }
  if (permitted.length + excluded.length === 0) throw new Error("Empty NameConstraints");
  return { permitted, excluded };
}

function parseAuthorityKeyIdentifier(bytes: Uint8Array): ParsedAuthorityKeyIdentifier {
  const seq = expectUniversal(parseExactDer(bytes), 16, true);
  const result: ParsedAuthorityKeyIdentifier = {};
  for (const child of readChildren(seq.value, 1)) {
    if (child.tagClass !== 2) throw new Error("Invalid AKI field");
    if (child.tagNumber === 0 && !child.constructed) {
      result.keyIdentifier = new Uint8Array(child.value);
    } else if (child.tagNumber === 1 && child.constructed) {
      const dirs: ParsedDistinguishedName[] = [];
      for (const nameNode of readChildren(child.value, 2)) {
        const parsed = parseGeneralName(nameNode, 3, false);
        if (parsed.type === 4 && "name" in parsed) dirs.push(parsed.name);
      }
      if (dirs.length > 0) result.authorityCertIssuerDirs = dirs;
    } else if (child.tagNumber === 2 && !child.constructed) {
      result.authorityCertSerialNumber = normalizeSerialBytes(child.value);
    }
  }
  return result;
}

function parseExtensionsBlock(extSeq: DerNode, details: ParsedX509Details): void {
  const seenExtnOids = new Set<string>();
  for (const extNode of readChildren(extSeq.value, 4)) {
    expectUniversal(extNode, 16, true);
    const extParts = readChildren(extNode.value, 5);
    if (extParts.length < 2 || extParts.length > 3) throw new Error("Invalid Extension");
    const oid = decodeOid(expectUniversal(extParts[0]!, 6, false).value);
    if (seenExtnOids.has(oid)) throw new Error(`Duplicate extension OID ${oid}`);
    seenExtnOids.add(oid);
    const critical = extParts.length === 3 ? decodeBoolean(extParts[1]!) : false;
    const valueNode = expectUniversal(extParts[extParts.length - 1]!, 4, false);
    details.extensions.push({ oid, critical });

    if (oid === OID_BASIC_CONSTRAINTS) {
      details.basicConstraints = parseBasicConstraints(valueNode.value);
    } else if (oid === OID_KEY_USAGE) {
      details.keyUsage = parseKeyUsage(valueNode.value);
    } else if (oid === OID_EKU) {
      details.extKeyUsage = parseExtKeyUsage(valueNode.value);
    } else if (oid === OID_SAN) {
      details.subjectAltNames = parseSubjectAltName(valueNode.value);
    } else if (oid === OID_NAME_CONSTRAINTS) {
      details.nameConstraints = parseNameConstraints(valueNode.value);
    } else if (oid === OID_SKI) {
      const ski = expectUniversal(parseExactDer(valueNode.value), 4, false);
      if (ski.value.length === 0) throw new Error("Empty SKI");
      details.subjectKeyIdentifier = new Uint8Array(ski.value);
    } else if (oid === OID_AKI) {
      details.authorityKeyIdentifier = parseAuthorityKeyIdentifier(valueNode.value);
    } else if (oid === OID_CRL_DP || oid === OID_CERT_POLICIES || oid === OID_AIA) {
      const seq = expectUniversal(parseExactDer(valueNode.value), 16, true);
      if (readChildren(seq.value, 1).length === 0) throw new Error("Empty sequence extension");
    }
  }
}

export function parseX509Der(rawDer: Uint8Array): ParsedX509Details {
  const certSeq = expectUniversal(parseExactDer(rawDer), 16, true);
  const certParts = readChildren(certSeq.value, 1);
  if (certParts.length !== 3) throw new Error("Certificate must have 3 elements");
  const tbsSeq = expectUniversal(certParts[0]!, 16, true);
  const outerSigAlg = parseAlgorithmIdentifier(certParts[1]!, 2);
  expectUniversal(certParts[2]!, 3, false);

  const tbs = readChildren(tbsSeq.value, 2);
  let idx = 0;
  let version = 0;
  if (idx < tbs.length && tbs[idx]!.tagClass === 2 && tbs[idx]!.constructed && tbs[idx]!.tagNumber === 0) {
    const versionChildren = readChildren(tbs[idx++]!.value, 3);
    if (versionChildren.length !== 1) throw new Error("Invalid certificate version");
    version = decodeNonNegativeInt(versionChildren[0]!);
    if (version > 2) throw new Error("Unsupported X.509 version");
  }
  if (idx + 6 > tbs.length) throw new Error("Truncated TBSCertificate");
  const serialNumber = normalizeSerialBytes(expectUniversal(tbs[idx++]!, 2, false).value);
  const tbsSigAlg = parseAlgorithmIdentifier(tbs[idx++]!, 3);
  if (!bytesEqual(outerSigAlg.raw, tbsSigAlg.raw)) {
    throw new Error("Certificate signatureAlgorithm mismatch");
  }
  const issuer = parseDistinguishedName(tbs[idx++]!, 3);
  expectUniversal(tbs[idx++]!, 16, true);
  const subject = parseDistinguishedName(tbs[idx++]!, 3);
  expectUniversal(tbs[idx++]!, 16, true);

  const details: ParsedX509Details = {
    version,
    serialNumber,
    signatureAlgorithm: outerSigAlg,
    issuer,
    subject,
    extensions: [],
  };

  let lastOptTag = 0;
  while (idx < tbs.length) {
    const opt = tbs[idx++]!;
    if (opt.tagClass !== 2 || opt.tagNumber <= lastOptTag || opt.tagNumber > 3) {
      throw new Error("Invalid TBSCertificate optional field");
    }
    lastOptTag = opt.tagNumber;
    if ((opt.tagNumber === 1 || opt.tagNumber === 2) && version < 1) {
      throw new Error("UniqueID requires X.509 v2 or v3");
    }
    if (opt.tagNumber === 3) {
      if (version !== 2 || !opt.constructed) throw new Error("Extensions require X.509 v3");
      const extWrapper = readChildren(opt.value, 3);
      if (extWrapper.length !== 1) throw new Error("Invalid Extensions wrapper");
      parseExtensionsBlock(expectUniversal(extWrapper[0]!, 16, true), details);
    }
  }
  return details;
}
