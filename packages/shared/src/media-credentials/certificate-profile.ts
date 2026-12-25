/**
 * Certificate signature schemes and the C2PA signing-certificate profile
 * (specs/media-content-credentials.md, Verification). Nothing here trusts a certificate.
 */
import { DerError, children, expect, oid, readDer, type Der } from "./der.js";
import { readAlgorithm, type AlgorithmIdentifier, type CertificateSummary } from "./x509.js";

const HASH_OIDS: Record<string, "SHA-256" | "SHA-384" | "SHA-512"> = {
  "2.16.840.1.101.3.4.2.1": "SHA-256",
  "2.16.840.1.101.3.4.2.2": "SHA-384",
  "2.16.840.1.101.3.4.2.3": "SHA-512",
};

/** How an issuer signed a certificate, in WebCrypto terms. */
export type CertificateSignatureScheme =
  | { kind: "ecdsa"; hash: "SHA-256" | "SHA-384" | "SHA-512" }
  | { kind: "rsa-pkcs1"; hash: "SHA-256" | "SHA-384" | "SHA-512" }
  | { kind: "rsa-pss"; hash: "SHA-256" | "SHA-384" | "SHA-512"; saltLength: number }
  | { kind: "ed25519" };

const ECDSA_SIGNATURES: Record<string, "SHA-256" | "SHA-384" | "SHA-512"> = {
  "1.2.840.10045.4.3.2": "SHA-256",
  "1.2.840.10045.4.3.3": "SHA-384",
  "1.2.840.10045.4.3.4": "SHA-512",
};

const RSA_SIGNATURES: Record<string, "SHA-256" | "SHA-384" | "SHA-512"> = {
  "1.2.840.113549.1.1.11": "SHA-256",
  "1.2.840.113549.1.1.12": "SHA-384",
  "1.2.840.113549.1.1.13": "SHA-512",
};

function isNull(parameters: Uint8Array | undefined): boolean {
  return parameters === undefined || (parameters.length === 2 && parameters[0] === 0x05 && parameters[1] === 0x00);
}

function smallInteger(bytes: Uint8Array, element: Der): number {
  const content = bytes.subarray(element.contentStart, element.end);
  if (element.tag !== 0x02 || content.length === 0 || content.length > 2 || (content[0]! & 0x80) !== 0) throw new DerError("Malformed DER integer.");
  if (content.length === 2 && content[0] === 0 && (content[1]! & 0x80) === 0) throw new DerError("DER integer is not minimally encoded.");
  return content.reduce((value, byte) => value * 256 + byte, 0);
}

/**
 * The scheme of a certificate signature algorithm. Returns undefined for an algorithm Orvlet does not
 * verify (for example SHA-1 based ones) and throws for malformed parameters.
 */
export function certificateSignatureScheme(algorithm: AlgorithmIdentifier): CertificateSignatureScheme | undefined {
  const ecdsa = ECDSA_SIGNATURES[algorithm.oid];
  if (ecdsa) {
    if (algorithm.parameters !== undefined) throw new DerError("ECDSA signature algorithm has parameters.");
    return { kind: "ecdsa", hash: ecdsa };
  }
  const rsa = RSA_SIGNATURES[algorithm.oid];
  if (rsa) {
    if (!isNull(algorithm.parameters)) throw new DerError("RSA signature algorithm parameters are malformed.");
    return { kind: "rsa-pkcs1", hash: rsa };
  }
  if (algorithm.oid === "1.3.101.112") {
    if (algorithm.parameters !== undefined) throw new DerError("Ed25519 signature algorithm has parameters.");
    return { kind: "ed25519" };
  }
  if (algorithm.oid !== "1.2.840.113549.1.1.10") return undefined;
  // RSASSA-PSS-params: hashAlgorithm [0], maskGenAlgorithm [1], saltLength [2], trailerField [3].
  if (!algorithm.parameters) throw new DerError("RSA-PSS signature algorithm has no parameters.");
  const bytes = algorithm.parameters;
  const sequence = expect(readDer(bytes, 0), 0x30, "RSA-PSS parameters");
  if (sequence.end !== bytes.length) throw new DerError("RSA-PSS parameters have trailing bytes.");
  let hashOid = "1.3.14.3.2.26"; // SHA-1 default
  let mgfHashOid = "1.3.14.3.2.26";
  let saltLength = 20;
  let lastTag = 0;
  for (const field of children(bytes, sequence)) {
    if (field.tag <= lastTag) throw new DerError("RSA-PSS parameters are out of order.");
    lastTag = field.tag;
    const [inner, ...extra] = children(bytes, field);
    if (!inner || extra.length) throw new DerError("RSA-PSS parameters are malformed.");
    if (field.tag === 0xa0) {
      const hash = readAlgorithm(bytes, inner, "RSA-PSS hash");
      if (!isNull(hash.parameters)) throw new DerError("RSA-PSS hash parameters are malformed.");
      hashOid = hash.oid;
    } else if (field.tag === 0xa1) {
      const mgf = readAlgorithm(bytes, inner, "RSA-PSS mask generation");
      if (mgf.oid !== "1.2.840.113549.1.1.8" || !mgf.parameters) throw new DerError("RSA-PSS mask generation is not MGF1.");
      const mgfHash = readAlgorithm(mgf.parameters, readDer(mgf.parameters, 0), "MGF1 hash");
      if (!isNull(mgfHash.parameters)) throw new DerError("MGF1 hash parameters are malformed.");
      mgfHashOid = mgfHash.oid;
    } else if (field.tag === 0xa2) {
      saltLength = smallInteger(bytes, inner);
    } else if (field.tag === 0xa3) {
      if (smallInteger(bytes, inner) !== 1) throw new DerError("RSA-PSS trailer field is not 1.");
    } else throw new DerError("RSA-PSS parameters are malformed.");
  }
  const hash = HASH_OIDS[hashOid];
  // WebCrypto's RSA-PSS uses MGF1 with the message hash; other combinations are not verified here.
  if (!hash || mgfHashOid !== hashOid) return undefined;
  return { kind: "rsa-pss", hash, saltLength };
}

/** ECDSA certificate signatures are DER `SEQUENCE { r, s }`; WebCrypto wants fixed-size r‖s. */
export function ecdsaSignatureToRaw(signature: Uint8Array, size: number): Uint8Array {
  const sequence = expect(readDer(signature, 0), 0x30, "ECDSA signature");
  if (sequence.end !== signature.length) throw new DerError("ECDSA signature has trailing bytes.");
  const parts = children(signature, sequence);
  if (parts.length !== 2) throw new DerError("ECDSA signature is malformed.");
  const out = new Uint8Array(size * 2);
  parts.forEach((part, index) => {
    expect(part, 0x02, "ECDSA signature value");
    let value = signature.subarray(part.contentStart, part.end);
    if (value.length === 0 || (value[0]! & 0x80) !== 0) throw new DerError("ECDSA signature value is malformed.");
    if (value.length > 1 && value[0] === 0 && (value[1]! & 0x80) === 0) throw new DerError("ECDSA signature value is not minimally encoded.");
    if (value[0] === 0) value = value.subarray(1);
    if (value.length > size) throw new DerError("ECDSA signature value is too long.");
    out.set(value, index * size + size - value.length);
  });
  return out;
}

/** Extended key usages the official C2PA reader accepts for a claim signing certificate. */
const C2PA_SIGNING_EKUS = new Set([
  "1.3.6.1.5.5.7.3.4", // id-kp-emailProtection
  "1.3.6.1.5.5.7.3.36", // id-kp-documentSigning
  "1.3.6.1.5.5.7.3.8", // id-kp-timeStamping
  "1.3.6.1.5.5.7.3.9", // id-kp-OCSPSigning
  "1.3.6.1.4.1.62558.2.1", // c2pa-kp-claimSigning
  "1.3.6.1.4.1.311.76.59.1.9", // Microsoft C2PA signing
]);

/**
 * C2PA certificate profile checks for the claim signing (end-entity) certificate. Returns the first
 * problem, or undefined. The official reader reports such a certificate as signingCredential.invalid.
 */
export function signingCertificateProblem(certificate: CertificateSummary): string | undefined {
  if (certificate.version !== 3) return "The signing certificate is not an X.509 version 3 certificate.";
  const keyUsage = certificate.extensions.get("2.5.29.15");
  if (!keyUsage) return "The signing certificate has no key usage extension.";
  const usageBits = readDer(keyUsage.value, 0);
  if (usageBits.tag !== 0x03 || usageBits.end !== keyUsage.value.length || usageBits.end - usageBits.contentStart < 2) {
    return "The signing certificate's key usage extension is malformed.";
  }
  const firstUsageByte = keyUsage.value[usageBits.contentStart + 1]!;
  if ((firstUsageByte & 0x80) === 0) return "The signing certificate may not be used for digital signatures.";
  if ((firstUsageByte & 0x04) !== 0) return "The signing certificate is a certificate-signing key.";
  const basic = certificate.extensions.get("2.5.29.19");
  if (basic) {
    const sequence = readDer(basic.value, 0);
    const [flag] = sequence.tag === 0x30 ? children(basic.value, sequence) : [];
    if (sequence.tag !== 0x30 || sequence.end !== basic.value.length) return "The signing certificate's basic constraints are malformed.";
    if (flag?.tag === 0x01 && basic.value[flag.contentStart] !== 0x00) return "The signing certificate is a certificate authority.";
  }
  const usage = certificate.extensions.get("2.5.29.37");
  if (!usage) return "The signing certificate has no extended key usage extension.";
  const list = readDer(usage.value, 0);
  if (list.tag !== 0x30 || list.end !== usage.value.length) return "The signing certificate's extended key usage is malformed.";
  const purposes = children(usage.value, list).map((element) => oid(usage.value, element));
  if (!purposes.length) return "The signing certificate's extended key usage is empty.";
  if (purposes.includes("2.5.29.37.0")) return "The signing certificate allows any extended key usage.";
  if (!purposes.some((purpose) => C2PA_SIGNING_EKUS.has(purpose))) return "The signing certificate's extended key usage does not allow C2PA claim signing.";
  return undefined;
}
