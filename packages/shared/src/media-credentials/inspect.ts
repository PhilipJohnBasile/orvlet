/**
 * Inspection without cryptography: finds embedded Content Credentials and describes what they
 * declare. Every result stays `not-run` (or `unknown`) until the user asks for verification.
 */
import { cborArray, cborField, cborText, type CborValue } from "./cbor.js";
import { readXmpProvenance, scanContainer } from "./containers.js";
import {
  assertionCbor,
  coseAlgorithm,
  coseCertificates,
  coseHasTimestamp,
  readCoseSign1,
  readManifestStore,
  type ParsedManifest,
  type ParsedStore,
} from "./manifest.js";
import type {
  MediaCredentialIngredient,
  MediaCredentialManifestSummary,
  MediaCredentialReport,
  MediaCredentialSigner,
  MediaCredentialWatermarkCheck,
} from "./types.js";
import { describeName, readCertificate } from "./x509.js";

export const COSE_ALGORITHM_NAMES: Record<number, string> = {
  [-7]: "ES256",
  [-35]: "ES384",
  [-36]: "ES512",
  [-37]: "PS256",
  [-38]: "PS384",
  [-39]: "PS512",
  [-8]: "Ed25519",
};

export const MEDIA_CREDENTIAL_WATERMARKS: readonly MediaCredentialWatermarkCheck[] = [
  {
    name: "Invisible provider watermarks",
    status: "unavailable",
    detail:
      "Orvlet has no verifier for proprietary invisible watermarks (for example image or audio watermarks that only the provider can detect). This check was not run, so it says nothing about whether such a watermark is present.",
  },
];

export const MEDIA_CREDENTIAL_NOTICES: readonly string[] = [
  "Verification runs on this Mac only. Orvlet does not upload the file to any verification service.",
  "A valid signature shows that the holder of the named certificate signed these credentials and that the checked data has not changed since. It does not prove that the content is true, who made it, or that the signer is who the certificate says.",
  "Missing credentials do not show that a person made the file, and they do not show that it was not generated or edited by AI.",
  "Orvlet ships no trust list, so a signer is never shown as trusted.",
];

function fingerprint(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return `${bytes.length.toString(16)}-${hash.toString(16).padStart(8, "0")}`;
}

function claimGenerator(claim: CborValue): string | undefined {
  const legacy = cborText(cborField(claim, "claim_generator"));
  if (legacy) return legacy;
  const info = cborField(claim, "claim_generator_info");
  const first = Array.isArray(info) ? info[0] : info;
  const name = cborText(cborField(first, "name"));
  const version = cborText(cborField(first, "version"));
  return name ? (version ? `${name} ${version}` : name) : undefined;
}

function manifestLabelFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const match = /^self#jumbf=\/?c2pa\/([^/]+)/u.exec(url);
  return match?.[1];
}

export function signerOf(manifest: ParsedManifest): { signer?: MediaCredentialSigner; timestampPresent: boolean; problem?: string } {
  if (!manifest.signatureBytes) return { timestampPresent: false };
  try {
    const cose = readCoseSign1(manifest.signatureBytes);
    const certificates = coseCertificates(cose);
    const algorithm = coseAlgorithm(cose);
    const timestampPresent = coseHasTimestamp(cose);
    const leaf = certificates[0];
    if (!leaf) return { timestampPresent, problem: "The claim signature carries no signing certificate." };
    const certificate = readCertificate(leaf);
    return {
      timestampPresent,
      signer: {
        subject: describeName(certificate.subject),
        issuer: describeName(certificate.issuer),
        ...(certificate.notBefore ? { notBefore: certificate.notBefore } : {}),
        ...(certificate.notAfter ? { notAfter: certificate.notAfter } : {}),
        algorithm: algorithm !== undefined ? (COSE_ALGORITHM_NAMES[algorithm] ?? `COSE algorithm ${algorithm}`) : "unspecified",
        certificateCount: certificates.length,
        selfIssued: certificate.selfIssued,
      },
    };
  } catch (error) {
    return { timestampPresent: false, problem: `The claim signature could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function summarizeManifest(store: Uint8Array, manifest: ParsedManifest): { summary: MediaCredentialManifestSummary; problems: string[] } {
  const problems = [...manifest.problems];
  const actions: string[] = [];
  const digitalSourceTypes: string[] = [];
  const ingredients: MediaCredentialIngredient[] = [];
  // Only assertions the claim references (the exact boxes its hashed URIs resolve to) describe the
  // file; anything else in the assertion store is unsigned and never summarised.
  for (const { label, box: assertion } of manifest.referencedAssertions) {
    try {
      if (label === "c2pa.actions" || label.startsWith("c2pa.actions.v2") || /^c2pa\.actions(__\d+)?$/u.test(label)) {
        for (const action of cborArray(cborField(assertionCbor(store, assertion), "actions"))) {
          const name = cborText(cborField(action, "action"));
          const source = cborText(cborField(action, "digitalSourceType"));
          if (name) actions.push(name);
          if (source && !digitalSourceTypes.includes(source)) digitalSourceTypes.push(source);
        }
      } else if (label.startsWith("c2pa.ingredient")) {
        const value = assertionCbor(store, assertion);
        const title = cborText(cborField(value, "dc:title")) ?? cborText(cborField(value, "title"));
        const relationship = cborText(cborField(value, "relationship"));
        const manifestLabel = manifestLabelFromUrl(
          cborText(cborField(cborField(value, "activeManifest"), "url")) ?? cborText(cborField(cborField(value, "c2pa_manifest"), "url")),
        );
        ingredients.push({ ...(title ? { title } : {}), ...(relationship ? { relationship } : {}), ...(manifestLabel ? { manifestLabel } : {}) });
      }
    } catch (error) {
      problems.push(`Assertion ${label} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const signing = signerOf(manifest);
  if (signing.problem) problems.push(signing.problem);
  const title = cborText(cborField(manifest.claim, "dc:title"));
  const generator = claimGenerator(manifest.claim);
  return {
    problems,
    summary: {
      label: manifest.label,
      ...(title ? { title } : {}),
      ...(generator ? { claimGenerator: generator } : {}),
      claimVersion: manifest.claimVersion,
      assertions: manifest.referencedAssertions.map((assertion) => assertion.label),
      actions,
      digitalSourceTypes,
      ingredients,
      ...(signing.signer ? { signer: signing.signer } : {}),
      timestampPresent: signing.timestampPresent,
    },
  };
}

function baseReport(partial: Pick<MediaCredentialReport, "format" | "formatName" | "presence" | "summary"> & Partial<MediaCredentialReport>): MediaCredentialReport {
  return {
    verification: "not-run",
    manifestCount: 0,
    declared: {},
    checks: [],
    trust: "not-evaluated",
    watermarks: [...MEDIA_CREDENTIAL_WATERMARKS],
    notices: [...MEDIA_CREDENTIAL_NOTICES],
    problems: [],
    ...partial,
  };
}

export interface InspectionInternals {
  report: MediaCredentialReport;
  store?: Uint8Array;
  parsed?: ParsedStore;
}

/** Inspects a file's bytes. Pure and synchronous; no network, no cryptography. */
export function inspectMediaCredentialsInternal(bytes: Uint8Array): InspectionInternals {
  const scan = scanContainer(bytes);
  const declared = readXmpProvenance(scan.xmp);
  if (scan.format === "unsupported") {
    return {
      report: baseReport({
        format: "unsupported",
        formatName: scan.formatName,
        presence: "unsupported-format",
        verification: "unknown",
        summary: `Unknown: Orvlet cannot read Content Credentials in this file type (${scan.formatName}).`,
        declared,
        problems: scan.problems,
      }),
    };
  }
  if (!scan.manifestStore) {
    const remote = declared.provenanceReference !== undefined;
    return {
      report: baseReport({
        format: scan.format,
        formatName: scan.formatName,
        presence: remote ? "remote" : "absent",
        verification: "unknown",
        summary: remote
          ? "Unknown: the file points to Content Credentials stored elsewhere. Orvlet does not fetch them."
          : "Unknown: no Content Credentials found. That does not show who or what made this file.",
        declared,
        problems: scan.problems,
      }),
    };
  }
  const store = scan.manifestStore;
  const manifestFingerprint = fingerprint(store);
  try {
    const parsed = readManifestStore(store);
    const active = parsed.manifests.at(-1);
    if (!active) throw new Error("The manifest store contains no manifest.");
    const { summary, problems } = summarizeManifest(store, active);
    return {
      store,
      parsed,
      report: baseReport({
        format: scan.format,
        formatName: scan.formatName,
        presence: "present",
        summary: "Content Credentials present. Not verified yet.",
        manifestCount: parsed.manifests.length,
        activeManifest: summary,
        manifestFingerprint,
        declared,
        problems: [...scan.problems, ...problems],
      }),
    };
  } catch (error) {
    return {
      store,
      report: baseReport({
        format: scan.format,
        formatName: scan.formatName,
        presence: "present",
        verification: "invalid",
        summary: "Invalid: the file carries Content Credentials that cannot be read.",
        manifestFingerprint,
        declared,
        problems: [...scan.problems, error instanceof Error ? error.message : String(error)],
      }),
    };
  }
}

export function inspectMediaCredentials(bytes: Uint8Array): MediaCredentialReport {
  return inspectMediaCredentialsInternal(bytes).report;
}
