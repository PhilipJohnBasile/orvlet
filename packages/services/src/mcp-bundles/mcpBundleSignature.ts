// Local verification of the detached PKCS#7 signature of an MCP Bundle (specs/mcp-bundles.md).
// Parses the DER SignedData, checks the content digest and the signer's signature with node:crypto,
// and builds the certificate chain against the CA certificates this runtime trusts. No network
// request (revocation, OCSP, timestamps) is made.
import { X509Certificate, createHash, verify as verifySignature } from "node:crypto";
import * as tls from "node:tls";
import type { McpBundleSignature } from "@orvlet/shared";
import type { McpBundleArchive } from "./mcpBundleZip.js";

interface DerNode {
  tag: number;
  /** Full TLV bytes. */
  bytes: Buffer;
  content: Buffer;
}

function readDer(buffer: Buffer, offset: number): DerNode {
  if (offset + 2 > buffer.length) throw new Error("Truncated DER");
  const tag = buffer[offset] ?? 0;
  if ((tag & 0x1f) === 0x1f) throw new Error("Unsupported DER tag");
  let length = buffer[offset + 1] ?? 0;
  let headerLength = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4) throw new Error("Unsupported DER length");
    length = 0;
    for (let index = 0; index < count; index += 1) length = length * 256 + (buffer[offset + 2 + index] ?? 0);
    headerLength += count;
  }
  const end = offset + headerLength + length;
  if (end > buffer.length) throw new Error("Truncated DER");
  return { tag, bytes: buffer.subarray(offset, end), content: buffer.subarray(offset + headerLength, end) };
}

function derChildren(node: DerNode): DerNode[] {
  const children: DerNode[] = [];
  let offset = 0;
  while (offset < node.content.length) {
    const child = readDer(node.content, offset);
    children.push(child);
    offset += child.bytes.length;
  }
  return children;
}

function decodeOid(node: DerNode): string {
  if (node.tag !== 0x06) throw new Error("Expected an OID");
  const bytes = node.content;
  const first = bytes[0] ?? 0;
  const parts = [Math.floor(first / 40), first % 40];
  let value = 0;
  for (const byte of bytes.subarray(1)) {
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join(".");
}

const OID_SIGNED_DATA = "1.2.840.113549.1.7.2";
const OID_MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const OID_CODE_SIGNING = "1.3.6.1.5.5.7.3.3";
const OID_ANY_EXTENDED_KEY_USAGE = "2.5.29.37.0";
const DIGESTS: Record<string, string> = {
  "2.16.840.1.101.3.4.2.1": "sha256",
  "2.16.840.1.101.3.4.2.2": "sha384",
  "2.16.840.1.101.3.4.2.3": "sha512",
};

interface ParsedSignedData {
  certificates: X509Certificate[];
  serialHex: string;
  digestAlgorithm: string;
  signedAttributes?: Buffer;
  messageDigest?: Buffer;
  signature: Buffer;
}

function normalizeSerial(hex: string): string {
  return hex.replace(/^0+/u, "").toUpperCase();
}

function parseSignedData(der: Buffer): ParsedSignedData {
  const contentInfo = derChildren(readDer(der, 0));
  if (!contentInfo[0] || decodeOid(contentInfo[0]) !== OID_SIGNED_DATA || contentInfo[1]?.tag !== 0xa0) {
    throw new Error("The signature is not PKCS#7 SignedData");
  }
  const signedDataNode = derChildren(contentInfo[1])[0];
  if (!signedDataNode) throw new Error("Empty SignedData");
  const fields = derChildren(signedDataNode);
  const certificateSet = fields.find((field) => field.tag === 0xa0);
  const signerInfos = fields.at(-1);
  if (!certificateSet || !signerInfos || signerInfos.tag !== 0x31) {
    throw new Error("The signature has no certificates or signer");
  }
  const certificates = derChildren(certificateSet).map((node) => new X509Certificate(node.bytes));
  const signers = derChildren(signerInfos);
  if (signers.length !== 1 || !signers[0]) throw new Error("Exactly one signer is supported");
  const signer = derChildren(signers[0]);
  const issuerAndSerial = signer[1] ? derChildren(signer[1]) : [];
  const serial = issuerAndSerial[1];
  const digestAlgorithmNode = signer[2] ? derChildren(signer[2])[0] : undefined;
  if (!serial || serial.tag !== 0x02 || !digestAlgorithmNode) throw new Error("Malformed signer info");
  const digestAlgorithm = DIGESTS[decodeOid(digestAlgorithmNode)];
  if (!digestAlgorithm) throw new Error("Unsupported digest algorithm");
  let index = 3;
  let signedAttributes: Buffer | undefined;
  let messageDigest: Buffer | undefined;
  if (signer[index]?.tag === 0xa0) {
    const attributes = signer[index] as DerNode;
    // Signed attributes are signed as a SET OF (tag 0x31), not the [0] IMPLICIT tag they carry.
    signedAttributes = Buffer.concat([Buffer.from([0x31]), attributes.bytes.subarray(1)]);
    for (const attribute of derChildren(attributes)) {
      const [type, values] = derChildren(attribute);
      if (type && values && decodeOid(type) === OID_MESSAGE_DIGEST) {
        messageDigest = derChildren(values)[0]?.content;
      }
    }
    index += 1;
  }
  const signature = signer[index + 1];
  if (!signature || signature.tag !== 0x04) throw new Error("Malformed signer signature");
  return {
    certificates,
    serialHex: normalizeSerial(serial.content.toString("hex")),
    digestAlgorithm,
    ...(signedAttributes ? { signedAttributes } : {}),
    ...(messageDigest ? { messageDigest } : {}),
    signature: signature.content,
  };
}

let cachedRoots: X509Certificate[] | null = null;

function trustedRoots(): X509Certificate[] {
  if (cachedRoots) return cachedRoots;
  const pems = new Set<string>(tls.rootCertificates);
  const getCaCertificates = (tls as { getCACertificates?: (type: string) => string[] }).getCACertificates;
  try {
    for (const pem of getCaCertificates?.("system") ?? []) pems.add(pem);
  } catch {
    // The OS store is optional; Node's bundled list still applies.
  }
  cachedRoots = [...pems].flatMap((pem) => {
    try {
      return [new X509Certificate(pem)];
    } catch {
      return [];
    }
  });
  return cachedRoots;
}

function commonName(distinguishedName: string): string | undefined {
  for (const line of distinguishedName.split(/\n|,\s*/u)) {
    const match = /^\s*CN=(.+)$/u.exec(line);
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

function isCurrentlyValid(certificate: X509Certificate, now: Date): boolean {
  return new Date(certificate.validFrom) <= now && now <= new Date(certificate.validTo);
}

function issuedBy(child: X509Certificate, issuer: X509Certificate): boolean {
  try {
    return child.checkIssued(issuer) && child.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

/**
 * `issuedBy` for a chain link: checkIssued compares names only, so the issuer must also be a CA
 * (basicConstraints CA:TRUE), or any end-entity certificate from a trusted root could sign a
 * certificate with any publisher name.
 */
function issuedByCa(child: X509Certificate, issuer: X509Certificate): boolean {
  try {
    return issuer.ca && issuedBy(child, issuer);
  } catch {
    return false;
  }
}

function chainIsTrusted(leaf: X509Certificate, pool: X509Certificate[], roots: X509Certificate[], now: Date): string | null {
  let current = leaf;
  for (let depth = 0; depth < 10; depth += 1) {
    if (!isCurrentlyValid(current, now)) return `The certificate "${commonName(current.subject) ?? current.subject}" is not valid now.`;
    if (roots.some((root) => root.fingerprint256 === current.fingerprint256)) return null;
    const root = roots.find((candidate) => issuedByCa(current, candidate));
    if (root) return isCurrentlyValid(root, now) ? null : "The root certificate is not valid now.";
    const next = pool.find(
      (candidate) => candidate.fingerprint256 !== current.fingerprint256 && issuedByCa(current, candidate),
    );
    if (!next) return "The certificate chain does not end at a trusted root.";
    current = next;
  }
  return "The certificate chain is too long.";
}

/** Restores the ZIP comment length the reference `mcpb sign` changes after signing. */
function withRestoredCommentLength(zip: Buffer, blockLength: number): Buffer | null {
  for (let offset = zip.length - 22; offset >= Math.max(0, zip.length - 22 - 0xffff); offset -= 1) {
    if (zip.readUInt32LE(offset) !== 0x06054b50) continue;
    const commentLength = zip.readUInt16LE(offset + 20);
    if (commentLength < blockLength) return null;
    const copy = Buffer.from(zip);
    copy.writeUInt16LE(commentLength - blockLength, offset + 20);
    return copy;
  }
  return null;
}

export function verifyMcpBundleSignature(archive: McpBundleArchive, now = new Date()): McpBundleSignature {
  if (archive.malformedSignature) return { status: "invalid", reason: archive.malformedSignature };
  if (!archive.signature) return { status: "unsigned" };
  let parsed: ParsedSignedData;
  try {
    parsed = parseSignedData(archive.signature.pkcs7);
  } catch (error) {
    return { status: "invalid", reason: `The signature cannot be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  const signer = parsed.certificates.find(
    (certificate) => normalizeSerial(certificate.serialNumber) === parsed.serialHex,
  );
  if (!signer) return { status: "invalid", reason: "The signing certificate is missing." };
  const details = {
    publisher: commonName(signer.subject) ?? signer.subject,
    issuer: commonName(signer.issuer) ?? signer.issuer,
    validFrom: new Date(signer.validFrom).toISOString(),
    validTo: new Date(signer.validTo).toISOString(),
    fingerprintSha256: signer.fingerprint256.replaceAll(":", "").toLowerCase(),
  };

  const candidates = [archive.zip, withRestoredCommentLength(archive.zip, archive.signature.blockLength)].filter(
    (candidate): candidate is Buffer => candidate !== null,
  );
  const verifies = (data: Buffer): boolean => {
    try {
      return verifySignature(parsed.digestAlgorithm, data, signer.publicKey, parsed.signature);
    } catch {
      return false;
    }
  };
  if (parsed.signedAttributes) {
    const digestMatches = candidates.some((content) =>
      parsed.messageDigest
        ? createHash(parsed.digestAlgorithm).update(content).digest().equals(parsed.messageDigest)
        : false,
    );
    if (!digestMatches) {
      return { status: "invalid", ...details, reason: "The bundle was changed after it was signed (digest mismatch)." };
    }
    if (!verifies(parsed.signedAttributes)) {
      return { status: "invalid", ...details, reason: "The signature does not verify." };
    }
  } else if (!candidates.some(verifies)) {
    return { status: "invalid", ...details, reason: "The signature does not verify." };
  }

  const usages = signer.keyUsage;
  if (usages && usages.length > 0 && !usages.includes(OID_CODE_SIGNING) && !usages.includes(OID_ANY_EXTENDED_KEY_USAGE)) {
    return { status: "untrusted", ...details, reason: "The certificate is not issued for code signing." };
  }
  if (signer.subject === signer.issuer && issuedBy(signer, signer)) {
    return { status: "self-signed", ...details };
  }
  const problem = chainIsTrusted(signer, parsed.certificates, trustedRoots(), now);
  return problem ? { status: "untrusted", ...details, reason: problem } : { status: "signed", ...details };
}
