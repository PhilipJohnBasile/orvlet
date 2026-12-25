/**
 * Explicit, local verification of embedded C2PA Content Credentials with WebCrypto: the COSE claim
 * signature against the embedded certificate, every hashed assertion URI, the data-hash binding to
 * the file bytes, and ingredient manifests. No network access and no trust list; a valid result is
 * never presented as trusted, true or as proof of authorship.
 */
import { cborArray, cborBytes, cborField, cborNumber, cborText, encodeCborSimple, type CborValue } from "./cbor.js";
import { inspectMediaCredentialsInternal } from "./inspect.js";
import { superboxHashedBytes } from "./jumbf.js";
import {
  assertionCbor,
  coseAlgorithm,
  coseCertificateChain,
  coseHasTimestamp,
  readCoseSign1,
  resolveJumbfUri,
  type ParsedManifest,
  type ParsedStore,
} from "./manifest.js";
import type { MediaCredentialCheck, MediaCredentialReport } from "./types.js";
import { certificateSignatureScheme, ecdsaSignatureToRaw, signingCertificateProblem } from "./certificate-profile.js";
import { readCertificate, type CertificateSummary, type PublicKeyKind } from "./x509.js";

/** The WebCrypto subset used here (`globalThis.crypto.subtle` in Node and Chromium). */
export interface CredentialSubtle {
  digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer>;
  importKey(format: "spki", keyData: Uint8Array, algorithm: unknown, extractable: boolean, usages: string[]): Promise<unknown>;
  verify(algorithm: unknown, key: unknown, signature: Uint8Array, data: Uint8Array): Promise<boolean>;
}

export interface VerifyMediaCredentialsOptions {
  subtle?: CredentialSubtle;
  now?: Date;
}

const DIGESTS: Record<string, string> = { sha256: "SHA-256", sha384: "SHA-384", sha512: "SHA-512" };

interface CoseAlgorithmSpec {
  key: PublicKeyKind[];
  importAlgorithm: unknown;
  verifyAlgorithm: unknown;
}

const COSE_ALGORITHMS: Record<number, CoseAlgorithmSpec> = {
  [-7]: { key: ["ec-p256"], importAlgorithm: { name: "ECDSA", namedCurve: "P-256" }, verifyAlgorithm: { name: "ECDSA", hash: "SHA-256" } },
  [-35]: { key: ["ec-p384"], importAlgorithm: { name: "ECDSA", namedCurve: "P-384" }, verifyAlgorithm: { name: "ECDSA", hash: "SHA-384" } },
  [-36]: { key: ["ec-p521"], importAlgorithm: { name: "ECDSA", namedCurve: "P-521" }, verifyAlgorithm: { name: "ECDSA", hash: "SHA-512" } },
  [-37]: { key: ["rsa", "rsa-pss"], importAlgorithm: { name: "RSA-PSS", hash: "SHA-256" }, verifyAlgorithm: { name: "RSA-PSS", saltLength: 32 } },
  [-38]: { key: ["rsa", "rsa-pss"], importAlgorithm: { name: "RSA-PSS", hash: "SHA-384" }, verifyAlgorithm: { name: "RSA-PSS", saltLength: 48 } },
  [-39]: { key: ["rsa", "rsa-pss"], importAlgorithm: { name: "RSA-PSS", hash: "SHA-512" }, verifyAlgorithm: { name: "RSA-PSS", saltLength: 64 } },
  [-8]: { key: ["ed25519"], importAlgorithm: { name: "Ed25519" }, verifyAlgorithm: { name: "Ed25519" } },
};

function defaultSubtle(): CredentialSubtle | undefined {
  return (globalThis as { crypto?: { subtle?: CredentialSubtle } }).crypto?.subtle;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function digest(subtle: CredentialSubtle, alg: string, data: Uint8Array): Promise<Uint8Array | undefined> {
  const name = DIGESTS[alg.toLowerCase()];
  return name ? new Uint8Array(await subtle.digest(name, data)) : undefined;
}

async function verifySignature(subtle: CredentialSubtle, manifest: ParsedManifest, now: Date): Promise<MediaCredentialCheck[]> {
  const id = `${manifest.label}:signature`;
  if (!manifest.signatureBytes) return [{ id, outcome: "failed", detail: "The manifest has no claim signature." }];
  try {
    const cose = readCoseSign1(manifest.signatureBytes);
    const algorithm = coseAlgorithm(cose);
    const spec = algorithm !== undefined ? COSE_ALGORITHMS[algorithm] : undefined;
    const chain = coseCertificateChain(cose);
    const leaf = chain.certificates[0];
    if (!leaf) return [{ id, outcome: "failed", detail: "The claim signature carries no signing certificate." }];
    if (!spec) return [{ id, outcome: "not-checked", detail: `The signature algorithm (${algorithm ?? "none"}) is not supported.` }];
    let certificates: CertificateSummary[];
    try {
      certificates = chain.certificates.map((der) => readCertificate(der));
    } catch (error) {
      return [{ id, outcome: "failed", detail: `The signing certificate chain is malformed: ${message(error)}` }];
    }
    const certificate = certificates[0]!;
    let profileProblem: string | undefined;
    try {
      profileProblem = signingCertificateProblem(certificate);
    } catch (error) {
      profileProblem = `The signing certificate's extensions are malformed: ${message(error)}`;
    }
    if (profileProblem) return [{ id: `${manifest.label}:certificate-profile`, outcome: "failed", detail: profileProblem }];
    if (!spec.key.includes(certificate.publicKeyKind)) {
      return [{ id, outcome: "failed", detail: "The signing certificate's key does not match the signature algorithm." }];
    }
    let key: unknown;
    try {
      key = await subtle.importKey("spki", certificate.spki, spec.importAlgorithm, false, ["verify"]);
    } catch (error) {
      // A key the system rejects as malformed (DataError) cannot have produced a valid signature: the
      // official reader reports claimSignature.mismatch. Only an unsupported key type stays unknown.
      if ((error as { name?: unknown } | null)?.name === "DataError") {
        return [{ id, outcome: "failed", detail: "The claim signature does not match: the signing certificate's public key is malformed." }];
      }
      return [{ id, outcome: "not-checked", detail: `The signing key could not be used on this system: ${message(error)}` }];
    }
    const toBeSigned = encodeCborSimple(["Signature1", cose.protectedBytes, new Uint8Array(), manifest.claimBytes]);
    const signed = await subtle.verify(spec.verifyAlgorithm, key, cose.signature, toBeSigned);
    const checks: MediaCredentialCheck[] = [
      signed
        ? { id, outcome: "passed", detail: "The claim signature matches the embedded signing certificate." }
        : { id, outcome: "failed", detail: "The claim signature does not match the claim. The credentials were changed after signing." },
    ];
    checks.push(await verifyCertificateChain(subtle, manifest, certificates, chain.protectedHeader));
    const validityId = `${manifest.label}:certificate-validity`;
    const before = certificate.notBefore ? Date.parse(certificate.notBefore) : Number.NaN;
    const after = certificate.notAfter ? Date.parse(certificate.notAfter) : Number.NaN;
    const inside = Number.isFinite(before) && Number.isFinite(after) && now.getTime() >= before && now.getTime() <= after;
    if (inside) checks.push({ id: validityId, outcome: "passed", detail: "The signing certificate is within its validity period now." });
    else if (coseHasTimestamp(cose)) {
      checks.push({ id: validityId, outcome: "not-checked", detail: "The signing certificate is outside its validity period now; the signing-time timestamp is present but Orvlet does not verify timestamps." });
    } else checks.push({ id: validityId, outcome: "failed", detail: "The signing certificate is outside its validity period and there is no signing-time timestamp." });
    return checks;
  } catch (error) {
    return [{ id, outcome: "failed", detail: `The claim signature could not be read: ${message(error)}` }];
  }
}

const CURVE_SIZES: Partial<Record<PublicKeyKind, { curve: string; size: number }>> = {
  "ec-p256": { curve: "P-256", size: 32 },
  "ec-p384": { curve: "P-384", size: 48 },
  "ec-p521": { curve: "P-521", size: 66 },
};

/** Verifies `subject`'s signature with `issuer`'s key: true, false, or undefined when not checkable. */
async function certificateSignedBy(subtle: CredentialSubtle, subject: CertificateSummary, issuer: CertificateSummary): Promise<boolean | undefined> {
  const scheme = certificateSignatureScheme(subject.signatureAlgorithm);
  if (!scheme) return undefined;
  let importAlgorithm: unknown;
  let verifyAlgorithm: unknown;
  let signature = subject.signatureValue;
  if (scheme.kind === "ecdsa") {
    const curve = CURVE_SIZES[issuer.publicKeyKind];
    if (!curve) return false;
    importAlgorithm = { name: "ECDSA", namedCurve: curve.curve };
    verifyAlgorithm = { name: "ECDSA", hash: scheme.hash };
    signature = ecdsaSignatureToRaw(signature, curve.size);
  } else if (scheme.kind === "rsa-pkcs1") {
    if (issuer.publicKeyKind !== "rsa") return false;
    importAlgorithm = { name: "RSASSA-PKCS1-v1_5", hash: scheme.hash };
    verifyAlgorithm = { name: "RSASSA-PKCS1-v1_5" };
  } else if (scheme.kind === "rsa-pss") {
    if (issuer.publicKeyKind !== "rsa" && issuer.publicKeyKind !== "rsa-pss") return false;
    importAlgorithm = { name: "RSA-PSS", hash: scheme.hash };
    verifyAlgorithm = { name: "RSA-PSS", saltLength: scheme.saltLength };
  } else {
    if (issuer.publicKeyKind !== "ed25519") return false;
    importAlgorithm = { name: "Ed25519" };
    verifyAlgorithm = { name: "Ed25519" };
  }
  let key: unknown;
  try {
    key = await subtle.importKey("spki", issuer.spki, importAlgorithm, false, ["verify"]);
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === "DataError") return false;
    return undefined;
  }
  return subtle.verify(verifyAlgorithm, key, signature, subject.tbs);
}

/**
 * Checks the embedded chain: each certificate must be signed by the next one's key, and a
 * self-issued last certificate must carry its own valid signature. Nothing is trusted; this only
 * shows that the certificates were not changed, which matters most when the chain sits in the
 * unprotected COSE header (claim v1), outside the claim signature.
 */
async function verifyCertificateChain(
  subtle: CredentialSubtle,
  manifest: ParsedManifest,
  certificates: CertificateSummary[],
  protectedHeader: boolean,
): Promise<MediaCredentialCheck> {
  const id = `${manifest.label}:certificate-chain`;
  for (const [index, certificate] of certificates.entries()) {
    const next = certificates[index + 1];
    const issuer = next ?? (certificate.selfIssued ? certificate : undefined);
    const name = index === 0 ? "The signing certificate" : `Certificate ${index + 1} of the chain`;
    if (!issuer) {
      if (index === 0 && !protectedHeader) {
        return { id, outcome: "not-checked", detail: "The signing certificate is outside the signed header and its issuer is not in the file, so Orvlet cannot check that it is unchanged." };
      }
      break;
    }
    let signed: boolean | undefined;
    try {
      signed = await certificateSignedBy(subtle, certificate, issuer);
    } catch (error) {
      return { id, outcome: "failed", detail: `${name}'s signature is malformed: ${message(error)}` };
    }
    if (signed === undefined) return { id, outcome: "not-checked", detail: `${name} uses a signature algorithm Orvlet does not check.` };
    if (!signed) return { id, outcome: "failed", detail: `${name} does not match its issuer's signature. It was changed or forged.` };
  }
  return { id, outcome: "passed", detail: "Every certificate in the embedded chain is signed by its issuer. The chain is not checked against a trust list." };
}

async function verifyAssertionHashes(subtle: CredentialSubtle, store: Uint8Array, parsed: ParsedStore, manifest: ParsedManifest): Promise<MediaCredentialCheck[]> {
  const checks: MediaCredentialCheck[] = [];
  if (!manifest.assertionRefs.length) checks.push({ id: `${manifest.label}:assertions`, outcome: "failed", detail: "The claim lists no assertions." });
  for (const ref of manifest.assertionRefs) {
    const id = `${manifest.label}:assertion:${ref.url.split("/").at(-1) ?? ref.url}`;
    const target = resolveJumbfUri(parsed, manifest, ref.url);
    if (!target) {
      checks.push({ id, outcome: "failed", detail: `The claim refers to ${ref.url}, which is missing or ambiguous.` });
      continue;
    }
    const hash = await digest(subtle, ref.alg ?? manifest.claimAlg, superboxHashedBytes(store, target));
    if (!hash) checks.push({ id, outcome: "not-checked", detail: `The hash algorithm ${ref.alg ?? manifest.claimAlg} is not supported.` });
    else if (equalBytes(hash, ref.hash)) checks.push({ id, outcome: "passed", detail: `Assertion ${target.label ?? ref.url} matches its hash in the claim.` });
    else checks.push({ id, outcome: "failed", detail: `Assertion ${target.label ?? ref.url} was changed after signing.` });
  }
  return checks;
}

/**
 * An ingredient assertion binds its parent by hashed URIs: the parent manifest (`activeManifest`, or
 * `c2pa_manifest` in older ingredients) and, in ingredient v3, the parent's claim signature box. A
 * changed parent box no longer matches even where its own signature still verifies (for example its
 * COSE padding), which the official reader reports as ingredient.manifest.mismatch.
 */
async function verifyIngredientReferences(subtle: CredentialSubtle, store: Uint8Array, parsed: ParsedStore, manifest: ParsedManifest): Promise<MediaCredentialCheck[]> {
  const checks: MediaCredentialCheck[] = [];
  for (const { label, box: assertion } of manifest.referencedAssertions) {
    if (!label.startsWith("c2pa.ingredient")) continue;
    let value: CborValue;
    try {
      value = assertionCbor(store, assertion);
    } catch {
      continue; // An unreadable ingredient assertion already fails its own assertion hash or summary.
    }
    for (const key of ["activeManifest", "c2pa_manifest", "claimSignature"] as const) {
      const ref = cborField(value, key);
      if (ref === undefined) continue;
      const id = `ingredient-reference:${label}:${key}`;
      const url = cborText(cborField(ref, "url"));
      const expected = cborBytes(cborField(ref, "hash"));
      if (!url || !expected) {
        checks.push({ id, outcome: "failed", detail: `Ingredient ${label} has a malformed ${key} reference.` });
        continue;
      }
      const target = resolveJumbfUri(parsed, manifest, url);
      if (!target) {
        checks.push({ id, outcome: "failed", detail: `Ingredient ${label} refers to ${url}, which is missing.` });
        continue;
      }
      const alg = cborText(cborField(ref, "alg")) ?? manifest.claimAlg;
      const actual = await digest(subtle, alg, superboxHashedBytes(store, target));
      if (!actual) checks.push({ id, outcome: "not-checked", detail: `The hash algorithm ${alg} is not supported.` });
      else if (equalBytes(actual, expected)) checks.push({ id, outcome: "passed", detail: `Ingredient ${label} matches its ${key} hash.` });
      else checks.push({ id, outcome: "failed", detail: `Ingredient ${label}: the parent's ${key === "claimSignature" ? "claim signature" : "manifest"} was changed after this file was signed.` });
    }
  }
  return checks;
}

async function verifyHardBinding(subtle: CredentialSubtle, bytes: Uint8Array, store: Uint8Array, manifest: ParsedManifest): Promise<MediaCredentialCheck> {
  const id = `${manifest.label}:hard-binding`;
  // The hard binding is the hash assertion the claim references, read from the exact box its hashed
  // URI resolves to (whose hash was checked against the claim), never a same-labelled box elsewhere.
  const bindings = manifest.referencedAssertions.filter((assertion) => assertion.label.startsWith("c2pa.hash."));
  if (bindings.length > 1) {
    return { id, outcome: "failed", detail: `The claim refers to more than one hard binding (${bindings.map((binding) => binding.label).join(", ")}).` };
  }
  const binding = bindings[0];
  if (!binding) return { id, outcome: "failed", detail: "The credentials do not bind to the file's data (no hash assertion)." };
  if (!/^c2pa\.hash\.data(__\d+)?$/u.test(binding.label)) {
    return { id, outcome: "not-checked", detail: `The file is bound with ${binding.label}, which Orvlet does not check.` };
  }
  try {
    const value = assertionCbor(store, binding.box);
    const expected = cborBytes(cborField(value, "hash"));
    const alg = cborText(cborField(value, "alg")) ?? manifest.claimAlg;
    if (!expected) return { id, outcome: "failed", detail: "The data hash assertion has no hash." };
    const ranges = cborArray(cborField(value, "exclusions"))
      .map((entry) => ({ start: cborNumber(cborField(entry, "start")) ?? -1, length: cborNumber(cborField(entry, "length")) ?? -1 }))
      .sort((left, right) => left.start - right.start);
    const parts: Uint8Array[] = [];
    let cursor = 0;
    for (const range of ranges) {
      if (range.start < cursor || range.length < 0 || range.start + range.length > bytes.length) {
        return { id, outcome: "failed", detail: "The data hash exclusions do not fit this file. The file was changed after signing." };
      }
      parts.push(bytes.subarray(cursor, range.start));
      cursor = range.start + range.length;
    }
    parts.push(bytes.subarray(cursor));
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const covered = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      covered.set(part, offset);
      offset += part.length;
    }
    const actual = await digest(subtle, alg, covered);
    if (!actual) return { id, outcome: "not-checked", detail: `The hash algorithm ${alg} is not supported.` };
    return equalBytes(actual, expected)
      ? { id, outcome: "passed", detail: "The file's data matches the signed data hash." }
      : { id, outcome: "failed", detail: "The file's data does not match the signed data hash. The file was edited after signing." };
  } catch (error) {
    return { id, outcome: "failed", detail: `The data hash assertion could not be read: ${message(error)}` };
  }
}

function summaryFor(report: MediaCredentialReport, checks: MediaCredentialCheck[]): Pick<MediaCredentialReport, "verification" | "summary"> {
  const failed = checks.find((check) => check.outcome === "failed");
  if (failed) return { verification: "invalid", summary: `Invalid: ${failed.detail}` };
  const unchecked = checks.find((check) => check.outcome === "not-checked");
  if (unchecked) return { verification: "unknown", summary: `Unknown: ${unchecked.detail}` };
  const signer = report.activeManifest?.signer?.subject ?? "an unnamed certificate";
  return {
    verification: "valid",
    summary: `Valid: the credentials are intact and signed with a certificate for ${signer}. The signer is not checked against a trust list.`,
  };
}

/** Runs local verification. Call only after the user asked for it. */
export async function verifyMediaCredentials(bytes: Uint8Array, options: VerifyMediaCredentialsOptions = {}): Promise<MediaCredentialReport> {
  const { report, store, parsed } = inspectMediaCredentialsInternal(bytes);
  if (!store || !parsed || report.presence !== "present" || report.verification === "invalid") {
    return report.verification === "not-run" ? { ...report, verification: "unknown" } : report;
  }
  const subtle = options.subtle ?? defaultSubtle();
  if (!subtle) {
    return { ...report, verification: "unknown", summary: "Unknown: this system offers no cryptography for verification." };
  }
  const now = options.now ?? new Date();
  const active = parsed.manifests.at(-1)!;
  const checks: MediaCredentialCheck[] = [];
  for (const problem of active.problems) checks.push({ id: `${active.label}:structure`, outcome: "failed", detail: problem });
  checks.push(...(await verifySignature(subtle, active, now)));
  checks.push(...(await verifyAssertionHashes(subtle, store, parsed, active)));
  checks.push(await verifyHardBinding(subtle, bytes, store, active));
  checks.push(...(await verifyIngredientReferences(subtle, store, parsed, active)));
  for (const ingredient of report.activeManifest?.ingredients ?? []) {
    const parent = parsed.manifests.find((manifest) => manifest.label === ingredient.manifestLabel);
    if (!ingredient.manifestLabel) continue;
    if (!parent) {
      checks.push({ id: `ingredient:${ingredient.manifestLabel}`, outcome: "failed", detail: `Ingredient manifest ${ingredient.manifestLabel} is missing from the file.` });
      continue;
    }
    const parentChecks: MediaCredentialCheck[] = [
      ...parent.problems.map((problem): MediaCredentialCheck => ({ id: `${parent.label}:structure`, outcome: "failed", detail: problem })),
      ...(await verifySignature(subtle, parent, now)),
      ...(await verifyAssertionHashes(subtle, store, parsed, parent)),
    ];
    const failed = parentChecks.find((check) => check.outcome === "failed");
    checks.push({
      id: `ingredient:${parent.label}`,
      outcome: failed ? "failed" : parentChecks.some((check) => check.outcome === "not-checked") ? "not-checked" : "passed",
      detail: failed
        ? `Ingredient ${ingredient.title ?? parent.label}: ${failed.detail}`
        : `Ingredient ${ingredient.title ?? parent.label} has an intact, signed manifest (its own file data is not part of this file).`,
    });
  }
  return { ...report, checks, ...summaryFor(report, checks) };
}
