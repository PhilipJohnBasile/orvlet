/**
 * Reads a C2PA manifest store (JUMBF + CBOR) into the structures verification needs. Reading never
 * evaluates trust; it only exposes what the file declares.
 */
import {
  CborTag,
  cborArray,
  cborBytes,
  cborField,
  cborNumber,
  cborText,
  decodeCbor,
  type CborValue,
} from "./cbor.js";
import { C2PA_UUID, boxPayload, readBoxes, readSuperbox, type JumbfSuperbox } from "./jumbf.js";

export interface HashedUri {
  url: string;
  hash: Uint8Array;
  alg?: string;
}

export interface ParsedManifest {
  label: string;
  superbox: JumbfSuperbox;
  claimVersion: 1 | 2;
  claim: CborValue;
  /** The exact claim CBOR bytes: the detached COSE payload. */
  claimBytes: Uint8Array;
  claimAlg: string;
  assertionRefs: HashedUri[];
  /**
   * The assertions the claim references, each the exact box its hashed URI resolves to inside this
   * manifest's assertion store, in claim order. Summaries, the hard binding and ingredient checks
   * read only these: a box that is merely present in the store (an appended duplicate, an
   * unreferenced extra) is never used, and its presence is a structural problem.
   */
  referencedAssertions: ReferencedAssertion[];
  signatureBytes?: Uint8Array;
  problems: string[];
}

export interface ReferencedAssertion {
  label: string;
  box: JumbfSuperbox;
  ref: HashedUri;
}

export interface ParsedStore {
  root: JumbfSuperbox;
  manifests: ParsedManifest[];
}

const MANIFEST_UUIDS = new Set<string>([C2PA_UUID.manifest, C2PA_UUID.updateManifest]);

/** Claim box labels and the claim version each one declares; any other label is an unsupported version. */
const CLAIM_VERSIONS: Record<string, 1 | 2> = { "c2pa.claim": 1, "c2pa.claim.v2": 2 };

function contentOf(store: Uint8Array, superbox: JumbfSuperbox, type = "cbor"): Uint8Array | undefined {
  const box = superbox.contents.find((candidate) => candidate.type === type);
  return box ? boxPayload(store, box) : undefined;
}

function hashedUris(value: CborValue): HashedUri[] {
  const out: HashedUri[] = [];
  for (const entry of cborArray(value)) {
    const url = cborText(cborField(entry, "url"));
    const hash = cborBytes(cborField(entry, "hash"));
    const alg = cborText(cborField(entry, "alg"));
    if (url && hash) out.push({ url, hash, ...(alg ? { alg } : {}) });
  }
  return out;
}

export function readManifestStore(store: Uint8Array): ParsedStore {
  const [first] = readBoxes(store, 0, store.length);
  if (!first) throw new Error("The manifest store is empty.");
  const root = readSuperbox(store, first);
  if (root.uuid !== C2PA_UUID.manifestStore) throw new Error("The embedded JUMBF data is not a C2PA manifest store.");
  requireRequestable(root);
  requireUniqueLabels(root, "manifest store");
  const manifests = root.children
    .filter((child) => MANIFEST_UUIDS.has(child.uuid))
    .map((child) => readManifest(store, child, root));
  return { root, manifests };
}

/** Every C2PA superbox is requestable by its label; the official reader rejects a store where one is not. */
function requireRequestable(superbox: JumbfSuperbox): void {
  if (!superbox.requestable || superbox.label === undefined) {
    throw new Error(`The C2PA box ${superbox.label ?? "(unlabelled)"} is not labelled and requestable.`);
  }
  // "/" separates JUMBF URI path segments and "=" ends the "self#jumbf=" prefix: a label with
  // either cannot be addressed, and the official reader rejects such a manifest.
  if (/[/=]/u.test(superbox.label)) throw new Error(`The C2PA box label ${superbox.label} contains a reserved character.`);
  for (const child of superbox.children) requireRequestable(child);
}

/** Two sibling boxes with one label make every URI to that label ambiguous. */
function duplicateLabels(superbox: JumbfSuperbox): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const child of superbox.children) {
    if (child.label === undefined) continue;
    if (seen.has(child.label)) duplicates.add(child.label);
    seen.add(child.label);
  }
  return [...duplicates];
}

function requireUniqueLabels(superbox: JumbfSuperbox, what: string): void {
  const [duplicate] = duplicateLabels(superbox);
  if (duplicate !== undefined) throw new Error(`The ${what} has more than one box labelled ${duplicate}.`);
}

function readManifest(store: Uint8Array, superbox: JumbfSuperbox, root: JumbfSuperbox): ParsedManifest {
  const problems: string[] = [];
  const label = superbox.label ?? "(unlabelled manifest)";
  // Exactly one claim and one claim signature per manifest; extra or relabelled boxes are structural
  // changes the official reader rejects, so they are never ignored in favour of the first match.
  const claimBoxes = superbox.children.filter((child) => child.uuid === C2PA_UUID.claim);
  const signatureBoxes = superbox.children.filter((child) => child.uuid === C2PA_UUID.signature);
  if (claimBoxes.length > 1) problems.push("The manifest has more than one claim.");
  if (signatureBoxes.length > 1) problems.push("The manifest has more than one claim signature.");
  const claimBox = claimBoxes[0];
  const declaredVersion = claimBox?.label !== undefined ? CLAIM_VERSIONS[claimBox.label] : undefined;
  if (claimBox && !declaredVersion) {
    problems.push(`The claim box label ${claimBox.label ?? "(none)"} names an unsupported claim version.`);
  }
  for (const duplicate of duplicateLabels(superbox)) problems.push(`The manifest has more than one box labelled ${duplicate}.`);
  const assertionStores = superbox.children.filter((child) => child.uuid === C2PA_UUID.assertionStore);
  if (assertionStores.length > 1) problems.push("The manifest has more than one assertion store.");
  const assertionStore = assertionStores[0];
  // A second assertion with the same label (for example an appended c2pa.hash.data) is never
  // ignored in favour of either copy: the official reader reports the assertion as not found.
  for (const duplicate of assertionStore ? duplicateLabels(assertionStore) : []) {
    problems.push(`The assertion store has more than one assertion labelled ${duplicate}.`);
  }
  const claimBytes = claimBox ? contentOf(store, claimBox) : undefined;
  let claim: CborValue = undefined;
  if (!claimBytes) problems.push("The manifest has no claim.");
  else {
    try {
      claim = decodeCbor(claimBytes);
    } catch (error) {
      problems.push(`The claim could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const claimVersion: 1 | 2 = declaredVersion ?? 1;
  const assertionRefs = claimVersion === 2
    ? [...hashedUris(cborField(claim, "created_assertions")), ...hashedUris(cborField(claim, "gathered_assertions"))]
    : hashedUris(cborField(claim, "assertions"));
  const referencedAssertions: ReferencedAssertion[] = [];
  const referencedBoxes = new Set<JumbfSuperbox>();
  for (const ref of assertionRefs) {
    const box = resolveIn(root, superbox, ref.url);
    if (!box) continue; // reported as a missing assertion by the hash check
    // Only a box of this manifest's own assertion store can be one of its assertions.
    if (!assertionStore || !assertionStore.children.includes(box) || box.label === undefined) {
      problems.push(`The claim refers to ${ref.url}, which is not an assertion of this manifest.`);
      continue;
    }
    if (referencedBoxes.has(box)) {
      problems.push(`The claim refers to assertion ${box.label} more than once.`);
      continue;
    }
    referencedBoxes.add(box);
    referencedAssertions.push({ label: box.label, box, ref });
  }
  const duplicated = new Set(assertionStore ? duplicateLabels(assertionStore) : []);
  for (const assertion of assertionStore?.children ?? []) {
    if (!referencedBoxes.has(assertion) && !(assertion.label !== undefined && duplicated.has(assertion.label))) {
      problems.push(`Assertion ${assertion.label ?? "(unlabelled)"} is in the assertion store but the claim does not refer to it.`);
    }
  }
  // The signature is the box the claim names, not whichever box carries the signature type.
  let signatureBytes: Uint8Array | undefined;
  if (claimBytes && claim !== undefined) {
    const signatureUri = cborText(cborField(claim, "signature"));
    const signatureBox = signatureUri ? resolveIn(root, superbox, signatureUri) : undefined;
    if (!signatureUri) problems.push("The claim does not name its signature.");
    else if (!signatureBox) problems.push(`The claim's signature ${signatureUri} is missing from the manifest.`);
    else if (signatureBox.uuid !== C2PA_UUID.signature || !signatureBoxes.includes(signatureBox)) {
      problems.push(`The claim's signature ${signatureUri} is not this manifest's claim signature box.`);
    } else signatureBytes = contentOf(store, signatureBox);
  }
  if (!signatureBytes && signatureBoxes.length === 0) problems.push("The manifest has no claim signature.");
  return {
    label,
    superbox,
    claimVersion,
    claim,
    claimBytes: claimBytes ?? new Uint8Array(),
    claimAlg: cborText(cborField(claim, "alg")) ?? "sha256",
    assertionRefs,
    referencedAssertions,
    ...(signatureBytes ? { signatureBytes } : {}),
    problems,
  };
}

/** Resolves a `self#jumbf=` URI against the active manifest (relative) or the store (absolute). */
export function resolveJumbfUri(
  parsed: ParsedStore,
  manifest: ParsedManifest,
  url: string,
): JumbfSuperbox | undefined {
  return resolveIn(parsed.root, manifest.superbox, url);
}

function resolveIn(root: JumbfSuperbox, manifestBox: JumbfSuperbox, url: string): JumbfSuperbox | undefined {
  const prefix = "self#jumbf=";
  if (!url.startsWith(prefix)) return undefined;
  const path = url.slice(prefix.length).split("/").filter((part) => part.length > 0);
  let cursor: JumbfSuperbox | undefined = url.slice(prefix.length).startsWith("/") ? undefined : manifestBox;
  let parts = path;
  if (!cursor) {
    // Absolute URIs start at the store; the official reader does not compare the store's own label.
    if (path[0] !== "c2pa") return undefined;
    cursor = root;
    parts = path.slice(1);
  }
  for (const part of parts) {
    // An ambiguous step (two siblings with this label) resolves to nothing, never to the first match.
    const matches: JumbfSuperbox[] = cursor.children.filter((child: JumbfSuperbox) => child.label === part);
    if (matches.length !== 1) return undefined;
    cursor = matches[0]!;
  }
  return cursor;
}

export function assertionCbor(store: Uint8Array, assertion: JumbfSuperbox): CborValue {
  const bytes = contentOf(store, assertion);
  return bytes ? decodeCbor(bytes) : undefined;
}

export interface CoseSign1 {
  protectedBytes: Uint8Array;
  protectedHeader: CborValue;
  unprotectedHeader: CborValue;
  signature: Uint8Array;
}

export function readCoseSign1(bytes: Uint8Array): CoseSign1 {
  let value = decodeCbor(bytes);
  if (value instanceof CborTag) {
    if (value.tag !== 18) throw new Error(`The claim signature uses COSE tag ${value.tag}, not COSE_Sign1.`);
    value = value.value;
  }
  const items = cborArray(value);
  const protectedBytes = cborBytes(items[0]);
  const signature = cborBytes(items[3]);
  if (items.length !== 4 || !protectedBytes || !signature) throw new Error("The claim signature is not a COSE_Sign1 structure.");
  // C2PA signs the claim as a detached payload: anything but nil in the payload slot is malformed.
  if (items[2] !== null) throw new Error("The claim signature does not use a detached payload.");
  return {
    protectedBytes,
    protectedHeader: protectedBytes.length ? decodeCbor(protectedBytes) : new Map(),
    unprotectedHeader: items[1],
    signature,
  };
}

/** The certificate chain (leaf first) from the COSE headers, protected header preferred. */
export function coseCertificates(cose: CoseSign1): Uint8Array[] {
  return coseCertificateChain(cose).certificates;
}

/**
 * The certificate chain and whether it came from the protected header. A chain in the unprotected
 * header (allowed for claim v1) is not covered by the claim signature, so its certificates must be
 * checked against each other.
 */
export function coseCertificateChain(cose: CoseSign1): { certificates: Uint8Array[]; protectedHeader: boolean } {
  for (const [header, protectedHeader] of [[cose.protectedHeader, true], [cose.unprotectedHeader, false]] as const) {
    const chain = cborField(header, 33) ?? cborField(header, "x5chain");
    if (chain instanceof Uint8Array) return { certificates: [chain], protectedHeader };
    const list = cborArray(chain).filter((entry): entry is Uint8Array => entry instanceof Uint8Array);
    if (list.length) return { certificates: list, protectedHeader };
  }
  return { certificates: [], protectedHeader: false };
}

export function coseAlgorithm(cose: CoseSign1): number | undefined {
  return cborNumber(cborField(cose.protectedHeader, 1));
}

export function coseHasTimestamp(cose: CoseSign1): boolean {
  return ["sigTst", "sigTst2", "sigTst3"].some((key) => cborField(cose.unprotectedHeader, key) !== undefined || cborField(cose.protectedHeader, key) !== undefined);
}
