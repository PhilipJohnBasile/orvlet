/**
 * Strict DER/X.509 reader for the certificates of a C2PA claim signature: names, validity, the
 * SubjectPublicKeyInfo bytes WebCrypto imports, the signed TBS bytes and the extensions the C2PA
 * certificate profile needs. It never trusts a certificate; it only reads and checks its structure.
 */

import { DerError, children, expect, oid, readDer, type Der } from "./der.js";

const NAME_OIDS: Record<string, string> = {
  "2.5.4.3": "CN",
  "2.5.4.10": "O",
  "2.5.4.11": "OU",
  "2.5.4.6": "C",
  "2.5.4.7": "L",
  "2.5.4.8": "ST",
  "1.2.840.113549.1.9.1": "E",
};

/** DirectoryString and the ASCII string types names use. */
const STRING_TAGS = new Set([0x0c, 0x13, 0x14, 0x16, 0x1e, 0x1c, 0x12, 0x1a]);

function decodeString(bytes: Uint8Array, element: Der): string {
  const content = bytes.subarray(element.contentStart, element.end);
  if (element.tag === 0x1e) {
    if (content.length % 2) throw new DerError("Malformed BMPString.");
    let out = "";
    for (let index = 0; index + 1 < content.length; index += 2) out += String.fromCharCode((content[index]! << 8) | content[index + 1]!);
    return out;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    throw new DerError("A certificate name is not valid text.");
  }
}

function readName(bytes: Uint8Array, name: Der): Record<string, string> {
  const out: Record<string, string> = {};
  for (const set of children(bytes, name)) {
    expect(set, 0x31, "name");
    for (const attribute of children(bytes, set)) {
      expect(attribute, 0x30, "name attribute");
      const parts = children(bytes, attribute);
      const [type, value] = parts;
      if (parts.length !== 2 || !type || !value || !STRING_TAGS.has(value.tag)) throw new DerError("Certificate name attribute is malformed.");
      const key = NAME_OIDS[oid(bytes, type)];
      const text = decodeString(bytes, value);
      if (key && out[key] === undefined) out[key] = text;
    }
  }
  return out;
}

function readTime(bytes: Uint8Array, element: Der): string {
  const text = new TextDecoder("ascii").decode(bytes.subarray(element.contentStart, element.end));
  const match = element.tag === 0x17
    ? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/u.exec(text)
    : element.tag === 0x18
      ? /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/u.exec(text)
      : null;
  if (!match) throw new DerError("Certificate validity time is malformed.");
  let year = Number(match[1]);
  if (element.tag === 0x17) year += year >= 50 ? 1900 : 2000;
  const [month, day, hour, minute, second] = [2, 3, 4, 5, 6].map((index) => Number(match[index]));
  const date = new Date(Date.UTC(year, month! - 1, day!, hour!, minute!, second!));
  if (date.getUTCMonth() !== month! - 1 || date.getUTCDate() !== day! || hour! > 23 || minute! > 59 || second! > 59) {
    throw new DerError("Certificate validity time is not a real date.");
  }
  return date.toISOString();
}

export type PublicKeyKind = "ec-p256" | "ec-p384" | "ec-p521" | "rsa" | "rsa-pss" | "ed25519" | "unknown";

export interface CertificateExtension {
  critical: boolean;
  /** The extension's OCTET STRING content (its DER value). */
  value: Uint8Array;
}

export interface CertificateSummary {
  subject: Record<string, string>;
  issuer: Record<string, string>;
  notBefore?: string;
  notAfter?: string;
  publicKeyKind: PublicKeyKind;
  spki: Uint8Array;
  selfIssued: boolean;
  /** 1, 2 or 3. */
  version: number;
  /** The exact TBSCertificate element: the bytes the issuer signed. */
  tbs: Uint8Array;
  /** The outer signature AlgorithmIdentifier (equal to the TBS copy, checked while reading). */
  signatureAlgorithm: AlgorithmIdentifier;
  signatureValue: Uint8Array;
  extensions: Map<string, CertificateExtension>;
}

export interface AlgorithmIdentifier {
  oid: string;
  /** The parameters element, when present. */
  parameters?: Uint8Array;
}

const CURVES: Record<string, PublicKeyKind> = {
  "1.2.840.10045.3.1.7": "ec-p256",
  "1.3.132.0.34": "ec-p384",
  "1.3.132.0.35": "ec-p521",
};

export function readAlgorithm(der: Uint8Array, element: Der | undefined, what: string): AlgorithmIdentifier {
  const sequence = expect(element, 0x30, what);
  const parts = children(der, sequence);
  if (parts.length < 1 || parts.length > 2) throw new DerError(`Certificate ${what} is malformed.`);
  const parameters = parts[1];
  return { oid: oid(der, parts[0]!), ...(parameters ? { parameters: der.slice(parameters.start, parameters.end) } : {}) };
}

function bitStringContent(der: Uint8Array, element: Der | undefined, what: string): Uint8Array {
  const bits = expect(element, 0x03, what);
  if (bits.end - bits.contentStart < 1 || der[bits.contentStart] !== 0) throw new DerError(`Certificate ${what} is malformed.`);
  return der.slice(bits.contentStart + 1, bits.end);
}

function readExtensions(der: Uint8Array, element: Der): Map<string, CertificateExtension> {
  const [list, ...extra] = children(der, element);
  if (extra.length) throw new DerError("Certificate extensions are malformed.");
  const extensions = new Map<string, CertificateExtension>();
  for (const extension of children(der, expect(list, 0x30, "extensions"))) {
    const parts = children(der, expect(extension, 0x30, "extension"));
    const id = oid(der, parts[0]!);
    let index = 1;
    let critical = false;
    if (parts[index]?.tag === 0x01) {
      const flag = parts[index]!;
      // DER encodes TRUE as 0xff and omits a FALSE default.
      if (flag.end - flag.contentStart !== 1 || der[flag.contentStart] !== 0xff) throw new DerError("Certificate extension flag is malformed.");
      critical = true;
      index += 1;
    }
    const value = expect(parts[index], 0x04, "extension value");
    if (parts.length !== index + 1) throw new DerError("Certificate extension is malformed.");
    if (extensions.has(id)) throw new DerError(`Certificate has extension ${id} more than once.`);
    extensions.set(id, { critical, value: der.slice(value.contentStart, value.end) });
  }
  return extensions;
}

/**
 * Reads an X.509 certificate strictly: every TBSCertificate field must be present in order with the
 * expected type, nothing may follow the certificate, and the outer and TBS signature algorithms must
 * be identical. A malformed certificate throws `DerError`.
 */
export function readCertificate(der: Uint8Array): CertificateSummary {
  const certificate = expect(readDer(der, 0), 0x30, "structure");
  if (certificate.end !== der.length) throw new DerError("Certificate has trailing bytes.");
  const top = children(der, certificate);
  if (top.length !== 3) throw new DerError("Certificate structure is malformed.");
  const tbs = expect(top[0], 0x30, "TBSCertificate");
  const signatureAlgorithm = readAlgorithm(der, top[1], "signature algorithm");
  const signatureValue = bitStringContent(der, top[2], "signature");
  const fields = children(der, tbs);
  let index = 0;
  let version = 1;
  if (fields[0]?.tag === 0xa0) {
    const [integer, ...extra] = children(der, fields[0]);
    const value = expect(integer, 0x02, "version");
    if (extra.length || value.end - value.contentStart !== 1 || der[value.contentStart]! > 2) throw new DerError("Certificate version is malformed.");
    version = der[value.contentStart]! + 1;
    index = 1;
  }
  expect(fields[index++], 0x02, "serial number");
  const tbsAlgorithm = fields[index++];
  readAlgorithm(der, tbsAlgorithm, "TBS signature algorithm");
  const outer = top[1]!;
  if (!equalBytes(der.subarray(tbsAlgorithm!.start, tbsAlgorithm!.end), der.subarray(outer.start, outer.end))) {
    throw new DerError("The certificate's two signature algorithm fields differ.");
  }
  const issuer = expect(fields[index++], 0x30, "issuer");
  const validity = expect(fields[index++], 0x30, "validity");
  const subject = expect(fields[index++], 0x30, "subject");
  const spki = expect(fields[index++], 0x30, "public key");
  let extensions = new Map<string, CertificateExtension>();
  // Optional issuerUniqueID [1], subjectUniqueID [2] and extensions [3], in that order.
  for (const tag of [0x81, 0xa1, 0x82, 0xa2]) if (fields[index]?.tag === tag) index += 1;
  if (fields[index]?.tag === 0xa3) {
    if (version !== 3) throw new DerError("Certificate has extensions but is not version 3.");
    extensions = readExtensions(der, fields[index]!);
    index += 1;
  }
  if (index !== fields.length) throw new DerError("Certificate has unexpected fields.");
  const times = children(der, validity);
  if (times.length !== 2) throw new DerError("Certificate validity is malformed.");
  const notBefore = readTime(der, times[0]!);
  const notAfter = readTime(der, times[1]!);
  const keyParts = children(der, spki);
  if (keyParts.length !== 2) throw new DerError("Certificate public key is malformed.");
  const algorithm = readAlgorithm(der, keyParts[0], "public key algorithm");
  const publicKeyBits = expect(keyParts[1], 0x03, "public key bits");
  bitStringContent(der, publicKeyBits, "public key bits");
  const parameters = algorithm.parameters ? readDer(algorithm.parameters, 0) : undefined;
  let publicKeyKind: PublicKeyKind = "unknown";
  if (algorithm.oid === "1.2.840.10045.2.1" && parameters?.tag === 0x06) publicKeyKind = CURVES[oid(algorithm.parameters!, parameters)] ?? "unknown";
  else if (algorithm.oid === "1.2.840.113549.1.1.1") publicKeyKind = "rsa";
  else if (algorithm.oid === "1.2.840.113549.1.1.10") publicKeyKind = "rsa-pss";
  else if (algorithm.oid === "1.3.101.112") publicKeyKind = "ed25519";
  const issuerBytes = der.subarray(issuer.start, issuer.end);
  const subjectBytes = der.subarray(subject.start, subject.end);
  return {
    subject: readName(der, subject),
    issuer: readName(der, issuer),
    notBefore,
    notAfter,
    publicKeyKind,
    spki:
      publicKeyKind === "rsa-pss"
        ? rsaEncryptionSpki(der.subarray(publicKeyBits.start, publicKeyBits.end))
        : der.slice(spki.start, spki.end),
    selfIssued: equalBytes(issuerBytes, subjectBytes),
    version,
    tbs: der.slice(tbs.start, tbs.end),
    signatureAlgorithm,
    signatureValue,
    extensions,
  };
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function derElement(tag: number, content: Uint8Array): Uint8Array {
  const length = content.length;
  const head = length < 0x80
    ? [tag, length]
    : length < 0x100
      ? [tag, 0x81, length]
      : length < 0x10000
        ? [tag, 0x82, length >> 8, length & 0xff]
        : [tag, 0x83, length >> 16, (length >> 8) & 0xff, length & 0xff];
  const out = new Uint8Array(head.length + length);
  out.set(head);
  out.set(content, head.length);
  return out;
}

/**
 * WebCrypto imports RSA keys only under the rsaEncryption algorithm identifier. An id-RSASSA-PSS
 * certificate key carries the same RSAPublicKey bits, so it is re-labelled for import; the COSE
 * algorithm still decides that PSS verification is used.
 */
function rsaEncryptionSpki(publicKeyBits: Uint8Array): Uint8Array {
  const rsaEncryption = Uint8Array.of(0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00);
  const algorithm = derElement(0x30, rsaEncryption);
  const body = new Uint8Array(algorithm.length + publicKeyBits.length);
  body.set(algorithm);
  body.set(publicKeyBits, algorithm.length);
  return derElement(0x30, body);
}

/** A readable one-line name: "CN, O" when present. */
export function describeName(name: Record<string, string>): string {
  const parts = [name.CN, name.O].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join(", ") : Object.values(name)[0] ?? "unnamed";
}
