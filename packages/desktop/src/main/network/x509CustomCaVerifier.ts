// Pure-TypeScript X.509 custom-CA chain, hostname, validity, BasicConstraints,
// KeyUsage/EKU, NameConstraints, and critical-extension verifier
// (specs/network-proxy.md, row 3309).

import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import { bytesEqual, distinguishedNamesEqual, parseRsaPssParams } from "./x509Asn1.js";
import { parseX509Der, type ParsedX509Details } from "./x509DerReader.js";
import { verifyPathNameConstraints } from "./x509NameConstraints.js";

export interface PresentedCertificateLike {
  data?: string;
  fingerprint?: string;
  issuerCert?: PresentedCertificateLike | null;
}

/**
 * Structured, non-PII diagnostic codes explaining why a custom-CA verification
 * failed. Never carries hostnames, IP addresses, certificate subjects, or PEMs.
 */
export type CustomCaRejectionReason =
  | "invalid_hostname_input"
  | "invalid_chain"
  | "chain_depth_exceeded"
  | "hostname_mismatch"
  | "untrusted_chain"
  | "certificate_expired"
  | "certificate_not_yet_valid"
  | "weak_signature_algorithm"
  | "weak_public_key"
  | "unknown_critical_extension"
  | "ca_basic_constraints_missing"
  | "path_length_exceeded"
  | "key_usage_violation"
  | "extended_key_usage_violation"
  | "name_constraints_violation";

export type CustomCaVerificationResult =
  | { valid: true }
  | { valid: false; reason: CustomCaRejectionReason };

export interface CustomCaVerifier {
  verify(hostname: string, certificate: PresentedCertificateLike | null | undefined): boolean;
  verifyDetailed(
    hostname: string,
    certificate: PresentedCertificateLike | null | undefined,
  ): CustomCaVerificationResult;
}

export interface CustomCaVerifierOptions {
  now?: () => number;
}

export const MAX_CUSTOM_CA_CHAIN_DEPTH = 10;

const SERVER_AUTH_OID = "1.3.6.1.5.5.7.3.1";
const ANY_EXTENDED_KEY_USAGE_OID = "2.5.29.37.0";
const RSA_PSS_OID = "1.2.840.113549.1.1.10";
const MGF1_OID = "1.2.840.113549.1.1.8";

const WEAK_SIGNATURE_OIDS = new Set([
  "1.2.840.113549.1.1.2", // md2WithRSAEncryption
  "1.2.840.113549.1.1.4", // md5WithRSAEncryption
  "1.2.840.113549.1.1.5", // sha1WithRSAEncryption
  "1.2.840.10040.4.3", // dsa-with-sha1
  "1.2.840.10045.4.1", // ecdsa-with-SHA1
]);

const STRONG_DIGEST_OIDS = new Set([
  "2.16.840.1.101.3.4.2.4", // SHA-224
  "2.16.840.1.101.3.4.2.1", // SHA-256
  "2.16.840.1.101.3.4.2.2", // SHA-384
  "2.16.840.1.101.3.4.2.3", // SHA-512
]);

const ALLOWED_EC_CURVES = new Set([
  "prime256v1",
  "secp256r1",
  "P-256",
  "secp384r1",
  "P-384",
  "secp521r1",
  "P-521",
]);

/**
 * Only accept critical extensions whose syntax and semantics are validated by
 * this verifier, Node's hostname checker, or standard path processing.
 */
export const SUPPORTED_CRITICAL_EXTENSION_OIDS: ReadonlySet<string> = new Set([
  "2.5.29.14", // subjectKeyIdentifier
  "2.5.29.15", // keyUsage
  "2.5.29.17", // subjectAltName
  "2.5.29.19", // basicConstraints
  "2.5.29.30", // nameConstraints
  "2.5.29.31", // cRLDistributionPoints
  "2.5.29.32", // certificatePolicies
  "2.5.29.35", // authorityKeyIdentifier
  "2.5.29.37", // extKeyUsage
  "1.3.6.1.5.5.7.1.1", // authorityInfoAccess
]);

interface ParsedCert {
  x509: X509Certificate;
  raw: Uint8Array;
  fingerprint256: string;
  details: ParsedX509Details;
  validFromMs: number;
  validToMs: number;
}

function parseCertificate(cert: X509Certificate): ParsedCert | null {
  try {
    const raw = new Uint8Array(cert.raw);
    const details = parseX509Der(raw);
    const validFromMs = cert.validFromDate.getTime();
    const validToMs = cert.validToDate.getTime();
    if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) return null;
    return {
      x509: cert,
      raw,
      fingerprint256: cert.fingerprint256,
      details,
      validFromMs,
      validToMs,
    };
  } catch {
    return null;
  }
}

function normalizeHostname(rawHostname: string): string | null {
  if (typeof rawHostname !== "string") return null;
  const trimmed = rawHostname.trim();
  if (!trimmed || /\s|\0/.test(trimmed)) return null;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const unwrapped = trimmed.slice(1, -1);
    return isIP(unwrapped) === 6 ? unwrapped : null;
  }
  return trimmed;
}

function checkAlgorithmAndKey(cert: ParsedCert): CustomCaRejectionReason | null {
  const sigAlg = cert.details.signatureAlgorithm;
  if (WEAK_SIGNATURE_OIDS.has(sigAlg.oid)) return "weak_signature_algorithm";
  if (sigAlg.oid === RSA_PSS_OID) {
    try {
      const pss = parseRsaPssParams(sigAlg.params);
      if (
        !STRONG_DIGEST_OIDS.has(pss.hashOid) ||
        pss.maskGenOid !== MGF1_OID ||
        !STRONG_DIGEST_OIDS.has(pss.maskGenHashOid)
      ) {
        return "weak_signature_algorithm";
      }
    } catch {
      return "weak_signature_algorithm";
    }
  }
  const key = cert.x509.publicKey;
  if (key.asymmetricKeyType === "rsa" || key.asymmetricKeyType === "rsa-pss") {
    if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) return "weak_public_key";
  } else if (key.asymmetricKeyType === "ec") {
    const curve = key.asymmetricKeyDetails?.namedCurve;
    if (!curve || !ALLOWED_EC_CURVES.has(curve)) return "weak_public_key";
  }
  return null;
}

function verifySignatureSafe(child: ParsedCert, issuer: ParsedCert): boolean {
  try {
    return child.x509.verify(issuer.x509.publicKey);
  } catch {
    return false;
  }
}

function isCandidateIssuer(child: ParsedCert, issuer: ParsedCert): boolean {
  if (!distinguishedNamesEqual(child.details.issuer, issuer.details.subject)) return false;
  const aki = child.details.authorityKeyIdentifier;
  if (aki) {
    if (aki.keyIdentifier && issuer.details.subjectKeyIdentifier) {
      if (!bytesEqual(aki.keyIdentifier, issuer.details.subjectKeyIdentifier)) return false;
    }
    if (aki.authorityCertSerialNumber) {
      if (!bytesEqual(aki.authorityCertSerialNumber, issuer.details.serialNumber)) return false;
    }
    if (aki.authorityCertIssuerDirs && aki.authorityCertIssuerDirs.length > 0) {
      if (
        !aki.authorityCertIssuerDirs.some((dir) =>
          distinguishedNamesEqual(dir, issuer.details.issuer),
        )
      ) {
        return false;
      }
    }
  }
  return verifySignatureSafe(child, issuer);
}

function caAuthorityEligibilityError(cert: ParsedCert): CustomCaRejectionReason | null {
  if (cert.details.basicConstraints?.cA !== true) return "ca_basic_constraints_missing";
  if (cert.details.keyUsage && !cert.details.keyUsage.keyCertSign) return "key_usage_violation";
  return null;
}

function validateVerifiedPath(
  path: readonly ParsedCert[],
  hostname: string,
  nowMs: number,
): CustomCaRejectionReason | null {
  if (path.length === 0) return "invalid_chain";
  if (path.length > MAX_CUSTOM_CA_CHAIN_DEPTH) return "chain_depth_exceeded";

  for (let index = 0; index < path.length; index += 1) {
    const cert = path[index]!;
    if (nowMs < cert.validFromMs) return "certificate_not_yet_valid";
    if (nowMs > cert.validToMs) return "certificate_expired";

    const cryptoErr = checkAlgorithmAndKey(cert);
    if (cryptoErr) return cryptoErr;

    for (const extension of cert.details.extensions) {
      if (extension.critical && !SUPPORTED_CRITICAL_EXTENSION_OIDS.has(extension.oid)) {
        return "unknown_critical_extension";
      }
    }

    const basic = cert.details.basicConstraints;
    const usage = cert.details.keyUsage;
    if (index > 0) {
      const caErr = caAuthorityEligibilityError(cert);
      if (caErr) return caErr;
      if (typeof basic?.pathLenConstraint === "number") {
        let nonSelfIssuedIntermediatesBelow = 0;
        for (let sub = 1; sub < index; sub += 1) {
          const mid = path[sub]!;
          if (!distinguishedNamesEqual(mid.details.subject, mid.details.issuer)) {
            nonSelfIssuedIntermediatesBelow += 1;
          }
        }
        if (nonSelfIssuedIntermediatesBelow > basic.pathLenConstraint) {
          return "path_length_exceeded";
        }
      }
    } else if (usage) {
      const allowedLeafUsage =
        usage.digitalSignature || usage.keyEncipherment || usage.keyAgreement;
      if (!allowedLeafUsage) return "key_usage_violation";
      if (usage.keyCertSign && basic?.cA !== true) return "key_usage_violation";
    }

    const eku = cert.details.extKeyUsage;
    if (
      eku &&
      !eku.includes(SERVER_AUTH_OID) &&
      !eku.includes(ANY_EXTENDED_KEY_USAGE_OID)
    ) {
      return "extended_key_usage_violation";
    }
  }

  if (!verifyPathNameConstraints(path, hostname)) return "name_constraints_violation";
  return null;
}

function parsePresentedChain(
  certificate: PresentedCertificateLike | null | undefined,
): { ok: true; chain: ParsedCert[] } | { ok: false; reason: CustomCaRejectionReason } {
  const chain: ParsedCert[] = [];
  const seen = new Set<string>();
  let current: PresentedCertificateLike | null | undefined = certificate;
  while (current) {
    if (!current.data) return { ok: false, reason: "invalid_chain" };
    let x509: X509Certificate;
    try {
      x509 = new X509Certificate(current.data);
    } catch {
      return { ok: false, reason: "invalid_chain" };
    }
    if (seen.has(x509.fingerprint256)) break;
    if (chain.length >= MAX_CUSTOM_CA_CHAIN_DEPTH) {
      return { ok: false, reason: "chain_depth_exceeded" };
    }
    const parsed = parseCertificate(x509);
    if (!parsed) return { ok: false, reason: "invalid_chain" };
    seen.add(parsed.fingerprint256);
    chain.push(parsed);
    current = current.issuerCert;
  }
  return chain.length > 0 ? { ok: true, chain } : { ok: false, reason: "invalid_chain" };
}

export function createCustomCaVerifier(
  trustedCertificates: readonly X509Certificate[],
  options: CustomCaVerifierOptions = {},
): CustomCaVerifier | null {
  if (trustedCertificates.length === 0) return null;
  const parsedTrusted: ParsedCert[] = [];
  for (const cert of trustedCertificates) {
    const parsed = parseCertificate(cert);
    if (!parsed) return null;
    parsedTrusted.push(parsed);
  }
  const trustedAuthorities = parsedTrusted.filter((c) => caAuthorityEligibilityError(c) === null);
  const now = options.now ?? Date.now;

  const verifyDetailed = (
    rawHostname: string,
    certificate: PresentedCertificateLike | null | undefined,
  ): CustomCaVerificationResult => {
    const hostname = normalizeHostname(rawHostname);
    if (!hostname) return { valid: false, reason: "invalid_hostname_input" };

    const parsed = parsePresentedChain(certificate);
    if (!parsed.ok) return { valid: false, reason: parsed.reason };
    const presented = parsed.chain;
    const leaf = presented[0]!;
    if (checkServerIdentity(hostname, leaf.x509.toLegacyObject())) {
      return { valid: false, reason: "hostname_mismatch" };
    }

    const nowMs = now();
    let bestRejection: CustomCaRejectionReason | null = null;
    const recordRejection = (reason: CustomCaRejectionReason): void => {
      if (bestRejection === null) bestRejection = reason;
    };

    const searchFrom = (path: ParsedCert[], usedPresented: ReadonlySet<number>): boolean => {
      if (path.length >= MAX_CUSTOM_CA_CHAIN_DEPTH) {
        recordRejection("chain_depth_exceeded");
        return false;
      }
      const current = path[path.length - 1]!;
      for (const anchor of trustedAuthorities) {
        if (bytesEqual(anchor.raw, current.raw)) continue;
        if (isCandidateIssuer(current, anchor)) {
          const policyErr = validateVerifiedPath([...path, anchor], hostname, nowMs);
          if (policyErr === null) return true;
          recordRejection(policyErr);
        }
      }
      for (let nextIndex = 1; nextIndex < presented.length; nextIndex += 1) {
        if (usedPresented.has(nextIndex)) continue;
        const intermediate = presented[nextIndex]!;
        if (!isCandidateIssuer(current, intermediate)) continue;
        const caErr = caAuthorityEligibilityError(intermediate);
        if (caErr !== null) {
          recordRejection(caErr);
          continue;
        }
        const nextUsed = new Set(usedPresented);
        nextUsed.add(nextIndex);
        if (searchFrom([...path, intermediate], nextUsed)) return true;
      }
      return false;
    };

    if (searchFrom([leaf], new Set([0]))) return { valid: true };

    // Direct self-signed leaf match: permitted only for a single-certificate
    // chain whose exact DER is explicitly configured in the custom CA PEM.
    if (
      presented.length === 1 &&
      parsedTrusted.some((anchor) => bytesEqual(anchor.raw, leaf.raw)) &&
      distinguishedNamesEqual(leaf.details.subject, leaf.details.issuer) &&
      verifySignatureSafe(leaf, leaf)
    ) {
      const leafErr = validateVerifiedPath([leaf], hostname, nowMs);
      return leafErr === null ? { valid: true } : { valid: false, reason: leafErr };
    }

    return { valid: false, reason: bestRejection ?? "untrusted_chain" };
  };

  return {
    verify: (hostname, certificate) => verifyDetailed(hostname, certificate).valid,
    verifyDetailed,
  };
}
