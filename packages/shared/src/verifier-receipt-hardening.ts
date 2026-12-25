/* oxlint-disable eslint(max-lines) -- The council-owned file contains the signed evidence, snapshot and receipt contracts. */
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { hashClaimCapsuleReceiptData } from "./claim-capsule.js";
import { evaluateVerifierReceipt, signedVerifierReceiptSchema } from "./verifier-receipt.js";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const gitSha = z.string().regex(/^[0-9a-f]{40}$/);
const label = z.string().trim().min(1).max(256);
const timestamp = z.iso.datetime().regex(/:\d{2}(?:\.\d{1,3})?Z$/);
const hashBytes = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

type GateFailure = { ok: false; reason: string };
const refuse = (reason: string): GateFailure => ({ ok: false, reason });

const auditCase = z.strictObject({
  language: label,
  family: label,
  candidateSource: z.string().min(1).max(256_000),
  testSource: z.string().min(1).max(256_000),
});

/** A trusted lexer must cover the full source, retaining literal text within code tokens. */
export type AuditLexer = (source: string, language: string) => Iterable<{
  kind: "code" | "comment" | "whitespace";
  text: string;
}>;

function normalizedTokens(source: string, language: string, lex: AuditLexer): string[] {
  const tokens: string[] = [];
  let offset = 0;
  for (const token of lex(source, language)) {
    if (!token.text.length || !source.startsWith(token.text, offset)) {
      throw new Error("Invalid audit token span.");
    }
    offset += token.text.length;
    if (token.kind === "code") tokens.push(token.text);
    else if (token.kind !== "comment" && (token.kind !== "whitespace" || !/^\s+$/.test(token.text))) {
      throw new Error("Invalid audit token category.");
    }
  }
  if (offset !== source.length || tokens.length === 0) throw new Error("Incomplete audit token stream.");
  return tokens;
}

export function hashUniqueAuditSuite(
  input: unknown,
  expectedFamilies: ReadonlyMap<string, string>,
  lex: AuditLexer,
): GateFailure | { ok: true; N: number; N_eff: number; audit_suite_sha256: string } {
  const parsed = z.array(auditCase).min(1).max(2048).safeParse(input);
  if (!parsed.success) return refuse("invalid-audit-suite");
  if (parsed.data.length !== expectedFamilies.size) return refuse("audit-family-inventory-mismatch");
  const families = new Set<string>();
  const bodies = new Set<string>();
  const ordered: { language: string; family: string; body: string }[] = [];
  let charsLeft = 16_000_000;
  for (const entry of parsed.data) {
    const { language, family, candidateSource, testSource } = entry;
    charsLeft -= candidateSource.length + testSource.length;
    if (charsLeft < 0) return refuse("audit-suite-too-large");
    if (families.has(family) || expectedFamilies.get(family) !== language) {
      return refuse("audit-family-inventory-mismatch");
    }
    let body: string;
    try {
      body = hashClaimCapsuleReceiptData([
        normalizedTokens(candidateSource, language, lex),
        normalizedTokens(testSource, language, lex),
      ]);
    } catch {
      return refuse("audit-body-normalization-failed");
    }
    if (bodies.has(body)) return refuse("recycled-audit-body");
    bodies.add(body);
    families.add(family);
    ordered.push({ language, family, body });
  }
  return {
    ok: true, N: ordered.length, N_eff: bodies.size,
    audit_suite_sha256: hashClaimCapsuleReceiptData(["audit-suite-v1", ordered]),
  };
}

const probeOperations = ["filesystem", "network", "exec"] as const;
const sandboxProbe = z.strictObject({
  language: label,
  operation: z.enum(probeOperations),
  compileExitCode: z.literal(0),
  reachedSyscall: z.literal(true),
  denialSource: z.literal("os"),
  errno: z.enum(["EPERM", "EACCES"]),
  probeSourceSha256: sha256,
});
const sandboxEvidence = z.strictObject({
  audit_suite_sha256: sha256,
  probes: z.array(sandboxProbe).min(3).max(192),
});

export interface ParentVerifierPin {
  ownerPublicKey: string;
  verifierRevisionSha256: string;
  candidateRevision: string;
  sandboxProfileSha256: string;
}

function verifyAttestation(evidence: unknown, domain: string, envelope: unknown, pin: ParentVerifierPin,
  minRunCount: number, requiredToolchains?: string[]): boolean {
  const parsed = signedVerifierReceiptSchema.safeParse(envelope);
  if (!parsed.success || !pin.ownerPublicKey || !sha256.safeParse(pin.verifierRevisionSha256).success ||
      !sha256.safeParse(pin.sandboxProfileSha256).success || !pin.candidateRevision ||
      parsed.data.receipt.stdoutSha256 !== hashClaimCapsuleReceiptData([domain, evidence])) return false;
  return evaluateVerifierReceipt(parsed.data, {
    requireSignature: true,
    trustedPublicKeys: [pin.ownerPublicKey],
    expectedVerifierRevisionSha256: pin.verifierRevisionSha256,
    expectedCandidateRevision: pin.candidateRevision,
    expectedSandboxProfileSha256: pin.sandboxProfileSha256,
    minRunCount,
    requiredToolchains,
  }).passed;
}

/** Validates evidence from the pinned parent observer, never the candidate's stdout. */
export function verifySandboxProbes(
  input: unknown,
  expectedProbeSources: ReadonlyMap<string, Readonly<Record<(typeof probeOperations)[number], string>>>,
  auditSuiteSha256: string,
  attestation: unknown,
  pin: ParentVerifierPin,
): GateFailure | { ok: true; probeCount: number } {
  const parsed = sandboxEvidence.safeParse(input);
  if (!parsed.success) return refuse("invalid-sandbox-probe");
  const { probes, audit_suite_sha256 } = parsed.data;
  if (audit_suite_sha256 !== auditSuiteSha256 || probes.length !== expectedProbeSources.size * probeOperations.length) {
    return refuse("sandbox-coverage-mismatch");
  }
  const seen = new Set<string>();
  for (const probe of probes) {
    const key = JSON.stringify([probe.language, probe.operation]);
    if (seen.has(key) || expectedProbeSources.get(probe.language)?.[probe.operation] !== probe.probeSourceSha256) {
      return refuse("sandbox-coverage-mismatch");
    }
    seen.add(key);
  }
  if (!verifyAttestation(parsed.data, "sandbox-probes-v1", attestation, pin, 1, [...expectedProbeSources.keys()])) {
    return refuse("untrusted-sandbox-evidence");
  }
  return { ok: true, probeCount: probes.length };
}

const witnessEvidence = z.strictObject({
  isolation: z.strictObject({
    processIsolated: z.literal(true),
    closeOnExec: z.literal(true),
    childWritable: z.literal(false),
    candidateKnowsNonce: z.literal(false),
    launcherMode: z.literal(0o111),
  }),
  promotion_eligible: z.literal(true),
  run_count: z.number().int().min(3),
  channelSha256: sha256,
});

/** The channel and challenge are supplied by the parent that owns the private descriptor. */
export function verifyIsolatedWitness(
  input: unknown,
  channelText: string,
  expectedNonceHex: string,
  attestation: unknown,
  pin: ParentVerifierPin,
): GateFailure | { ok: true } {
  const parsed = witnessEvidence.safeParse(input);
  if (!parsed.success || !sha256.safeParse(expectedNonceHex).success || channelText.length > 4096) {
    return refuse("invalid-witness-isolation");
  }
  const matches = [...channelText.matchAll(/^ORVLET_WITNESS\b.*$/gm)];
  const marker = matches.length === 1 && /^ORVLET_WITNESS ([a-f0-9]{64}) PASS$/.exec(matches[0]![0]);
  if (!marker || !timingSafeEqual(Buffer.from(marker[1]!, "hex"), Buffer.from(expectedNonceHex, "hex")) ||
      hashBytes(Buffer.from(channelText)) !== parsed.data.channelSha256) {
    return refuse("witness-mismatch");
  }
  const signed = signedVerifierReceiptSchema.safeParse(attestation);
  if (!signed.success || signed.data.receipt.runCount !== parsed.data.run_count ||
      !verifyAttestation(parsed.data, "isolated-witness-v1", signed.data, pin, 3)) {
    return refuse("untrusted-witness");
  }
  return { ok: true };
}

const policyFields = {
  maxPld: z.number().int().min(0).max(32),
  maxNeural: z.number().int().min(0).max(32),
};
const specPolicy = z.strictObject({ ...policyFields, swapAlternate: z.boolean().optional() });

/** One resolver for all stages. V1 is exactly the two-field legacy digest. */
export function resolveSpeculativePolicy(input: unknown) {
  const parsed = specPolicy.safeParse(input);
  if (!parsed.success) return refuse("invalid-speculative-policy");
  const { maxPld, maxNeural, swapAlternate } = parsed.data;
  const legacy = { maxPld, maxNeural };
  const policy = Object.freeze({ ...legacy, swapAlternate: swapAlternate ?? false });
  return {
    ok: true as const,
    version: swapAlternate === undefined ? 1 : 2,
    policy,
    digest: hashClaimCapsuleReceiptData(swapAlternate === undefined ? legacy : ["speculative-policy-v2", policy]),
  };
}

const round = z.strictObject({
  source: z.enum(["pld", "neural"]),
  proposals: z.array(z.enum(["token", "eos", "swapped-alternate"])).max(32),
});
const speculativeReceipt = z.strictObject({
  policySha256: sha256,
  budget: z.number().int().min(1).max(8192),
  rounds: z.array(round).min(1).max(512),
  emitted: z.number().int().min(1).max(8192),
  accepted: z.number().int().min(0).max(8192),
  swaps: z.number().int().min(0).max(8192),
  alternateHits: z.number().int().min(0).max(1),
  finish: z.enum(["eos", "length"]),
});

type Counters = { emitted: number; accepted: number; swaps: number; alternateHits: number };
type DecoderState = Counters & { finish: "active" | "eos" | "length" };

/** One round enumerates first rejection or accepted EOS, plus fallback/bonus token. */
function* advanceRound(
  state: DecoderState, proposals: z.infer<typeof round>["proposals"], budget: number,
): Generator<DecoderState> {
  let prefix = state;
  for (const proposal of proposals) {
    const swapped = proposal === "swapped-alternate";
    const attempted = { ...prefix, emitted: prefix.emitted + 1, swaps: prefix.swaps + Number(swapped) };
    if (proposal === "token") yield { ...attempted, finish: "eos" };
    yield { ...attempted, finish: attempted.emitted === budget ? "length" : "active" };
    prefix = {
      ...attempted,
      accepted: attempted.accepted + 1,
      alternateHits: attempted.alternateHits + Number(swapped),
      finish: swapped || proposal === "eos" ? "eos" : attempted.emitted === budget ? "length" : "active",
    };
    if (prefix.finish !== "active") {
      yield prefix;
      return;
    }
  }
  const emitted = prefix.emitted + 1;
  yield { ...prefix, emitted, finish: "eos" };
  yield { ...prefix, emitted, finish: emitted === budget ? "length" : "active" };
}

export function validateSpeculativeReachability(
  input: unknown, inputPolicy: unknown,
): GateFailure | { ok: true } {
  const parsed = speculativeReceipt.safeParse(input);
  const resolved = resolveSpeculativePolicy(inputPolicy);
  if (!parsed.success || !resolved.ok) return refuse("invalid-speculative-receipt");
  const receipt = parsed.data;
  const { budget, rounds } = receipt;
  if (receipt.policySha256 !== resolved.digest) return refuse("speculative-policy-mismatch");
  if (receipt.emitted > budget) return refuse("unreachable-speculative-receipt");
  let frontier: DecoderState[] = [{ emitted: 0, accepted: 0, swaps: 0, alternateHits: 0, finish: "active" }];
  let workLeft = 1_000_000;
  for (const [index, step] of rounds.entries()) {
    const { source, proposals } = step;
    const cap = source === "pld" ? resolved.policy.maxPld : resolved.policy.maxNeural;
    if (proposals.length > cap || proposals.includes("swapped-alternate") && !resolved.policy.swapAlternate) {
      return refuse("speculative-policy-mismatch");
    }
    const expectedFinish = index === rounds.length - 1 ? receipt.finish : "active";
    const next = new Map<string, DecoderState>();
    for (const state of frontier) {
      for (const row of advanceRound(state, proposals, budget)) {
        if (--workLeft < 0) return refuse("speculative-reachability-work-limit");
        if (row.finish !== expectedFinish || row.emitted > receipt.emitted ||
            row.accepted > receipt.accepted || row.swaps > receipt.swaps || row.alternateHits > receipt.alternateHits) continue;
        const counts = [row.emitted, row.accepted, row.swaps, row.alternateHits];
        if (index === rounds.length - 1) {
          if (row.emitted === receipt.emitted && row.accepted === receipt.accepted &&
              row.swaps === receipt.swaps && row.alternateHits === receipt.alternateHits) return { ok: true };
        } else {
          next.set(counts.join(":"), row);
        }
      }
    }
    if (next.size === 0) break;
    frontier = [...next.values()];
  }
  return refuse("unreachable-speculative-receipt");
}

export interface StagingFilePin {
  readonly sha256: string;
  readonly storage: "git" | "lfs";
}
interface FrozenFile {
  readonly sha256: string;
  readonly gitBlobId: string;
  readonly storage: "git" | "lfs";
}

function validStagePath(path: string): boolean {
  return /^[A-Za-z0-9_. /-]{1,512}$/.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== ".." &&
      part === part.trim() && !part.endsWith(".") && part.toLowerCase() !== ".git");
}

function gitBlobId(bytes: Uint8Array): string {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

const frozenStageMarker: unique symbol = Symbol("validated staging snapshot");
export interface FrozenStagingSnapshot {
  readonly [frozenStageMarker]: true;
  readonly snapshotSha256: string;
  readonly shortlist_k: number;
  read(path: string): Uint8Array | undefined;
  inventory(): Iterable<readonly [string, FrozenFile]>;
}

const validatedSnapshots = new WeakSet<FrozenStagingSnapshot>();

/** Capture once, validate the captured bytes, and serve only copies of those bytes. */
export function validateStagingSnapshot(
  source: ReadonlyMap<string, Uint8Array>,
  pins: ReadonlyMap<string, StagingFilePin>,
  config: { shortlistPath: string; shortlist_k: number; entrypoints: readonly string[] },
  validateLocalImports: (stage: Pick<FrozenStagingSnapshot, "read" | "inventory">) => boolean,
): GateFailure | { ok: true; snapshot: FrozenStagingSnapshot } {
  if (source.size === 0 || source.size > 4096 ||
      !Number.isSafeInteger(config.shortlist_k) || config.shortlist_k < 0 || !config.entrypoints.length) {
    return refuse("staging-inventory-mismatch");
  }
  const files = new Map<string, Buffer>();
  const metadata = new Map<string, FrozenFile>();
  const paths = new Set<string>();
  let totalBytes = 0;
  for (const [path, original] of source) {
    if (!validStagePath(path) || paths.has(path.toLowerCase()) || !(original instanceof Uint8Array) ||
        Object.prototype.toString.call(original.buffer) === "[object SharedArrayBuffer]") {
      return refuse("invalid-staging-file");
    }
    totalBytes += original.byteLength;
    if (totalBytes > 1024 ** 3) return refuse("staging-snapshot-too-large");
    paths.add(path.toLowerCase());
    files.set(path, Buffer.from(original));
  }
  if (files.size !== pins.size) return refuse("staging-inventory-mismatch");
  for (const [path, bytes] of files) {
    const pin = pins.get(path);
    const digest = hashBytes(bytes);
    if (!pin || pin.sha256 !== digest || (pin.storage !== "git" && pin.storage !== "lfs")) {
      return refuse("staging-file-pin-mismatch");
    }
    const gitBytes = pin.storage === "git" ? bytes : Buffer.from(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${bytes.length}\n`,
    );
    metadata.set(path, Object.freeze({ sha256: digest, gitBlobId: gitBlobId(gitBytes), storage: pin.storage }));
  }
  for (const path of paths) {
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      if (paths.has(path.slice(0, slash))) return refuse("invalid-staging-file");
    }
  }
  if (!config.entrypoints.every((path) => files.has(path))) return refuse("missing-staging-entrypoint");

  const configBytes = files.get(config.shortlistPath);
  if (!configBytes || configBytes.length > 256_000) return refuse("missing-shortlist-config");
  try {
    const parsed = z.object({ shortlist_k: z.number().int().nonnegative() }).parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(configBytes)),
    );
    if (parsed.shortlist_k !== config.shortlist_k) return refuse("shortlist-config-mismatch");
  } catch {
    return refuse("invalid-shortlist-config");
  }
  const sortedInventory = [...metadata].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const snapshot: FrozenStagingSnapshot = Object.freeze({
    [frozenStageMarker]: true as const,
    snapshotSha256: hashClaimCapsuleReceiptData(["staging-v1", sortedInventory]),
    shortlist_k: config.shortlist_k,
    read(path: string) {
      const bytes = files.get(path);
      return bytes ? Uint8Array.from(bytes) : undefined;
    },
    *inventory() {
      for (const [path, item] of sortedInventory) yield [path, item] as const;
    },
  });
  try {
    if (validateLocalImports(snapshot) !== true) return refuse("invalid-staging-local-imports");
  } catch {
    return refuse("invalid-staging-local-imports");
  }
  validatedSnapshots.add(snapshot);
  return { ok: true, snapshot };
}

const hubCommit = z.strictObject({
  revision: gitSha,
  files: z.array(z.strictObject({
    path: z.string(),
    blob_id: gitSha,
    lfs: z.strictObject({ sha256 }).optional(),
  })).min(1).max(4096),
});

/** The Hub adapter must supply the complete tree from the pinned immutable commit. */
export function verifyHubCommit(
  snapshot: FrozenStagingSnapshot,
  input: unknown,
  pin: { revision: string; snapshotSha256: string },
  envRevisionOverride: string | undefined,
): GateFailure | { ok: true; revision: string } {
  const parsed = hubCommit.safeParse(input);
  if (!parsed.success || !validatedSnapshots.has(snapshot) ||
      parsed.data.revision !== pin.revision || snapshot.snapshotSha256 !== pin.snapshotSha256) {
    return refuse("unverified-hub-commit");
  }
  if (envRevisionOverride !== undefined && envRevisionOverride !== pin.revision) {
    return refuse("unverified-hub-revision-override");
  }
  const expected = new Map(snapshot.inventory());
  for (const file of parsed.data.files) {
    const pinned = expected.get(file.path);
    if (!pinned || file.blob_id !== pinned.gitBlobId ||
        (pinned.storage === "lfs" ? file.lfs?.sha256 !== pinned.sha256 : file.lfs !== undefined)) {
      return refuse("hub-file-pin-mismatch");
    }
    expected.delete(file.path);
  }
  if (expected.size) return refuse("hub-inventory-mismatch");
  return { ok: true, revision: parsed.data.revision };
}

const registration = z.strictObject({
  registered_at: timestamp,
  dataset_slice_sha256: sha256,
  positive_control: label,
  known_dirty_mutants: z.array(label).min(1).max(256),
  teacher_baseline: label,
  stage_snapshot_shas: z.record(label, sha256),
  rerun_command: z.string().trim().min(1).max(8192),
  fixed_work_tokens: z.number().int().positive(),
});
const capsuleReceipt = z.strictObject({
  recorded_at: timestamp,
  receipt_sha256: sha256,
  stage: label,
  stage_snapshot_sha256: sha256,
  dataset_slice_sha256: sha256,
  control: label,
  outcome: z.enum(["passed", "killed"]),
  unprivileged: z.boolean(),
  contention_samples: z.number().int().nonnegative(),
  work_tokens: z.number().int().positive(),
  ms_per_token: z.number().positive(),
});
const correction = z.strictObject({
  recorded_at: timestamp,
  reason: z.string().trim().min(1).max(8192),
  receipt_sha256: sha256,
});
const preRegisteredCapsule = z.strictObject({
  pre_registered_capsule: registration,
  receipts: z.array(capsuleReceipt).min(3).max(4096),
  corrections: z.array(correction).max(4096),
});
type Capsule = z.infer<typeof preRegisteredCapsule>;

/** Prior state and receipt inventory come from the trusted append-only ledger/receipt verifier. */
export function validatePreRegisteredCapsule(
  input: unknown,
  registeredSha256: string,
  verifiedReceiptHeaders: ReadonlyMap<string, string>,
  prior?: { capsule: unknown; sha256: string },
): GateFailure | { ok: true; sha256: string } {
  const parsed = preRegisteredCapsule.safeParse(input);
  if (!parsed.success) return refuse("invalid-preregistered-capsule");
  const capsule = parsed.data;
  const { pre_registered_capsule: rules, receipts, corrections } = capsule;
  if (hashClaimCapsuleReceiptData(rules) !== registeredSha256 || !Object.keys(rules.stage_snapshot_shas).length) {
    return refuse("preregistration-pin-mismatch");
  }
  const names = [rules.positive_control, rules.teacher_baseline, ...rules.known_dirty_mutants];
  const required = new Set(names);
  if (required.size !== names.length) return refuse("duplicate-preregistered-control");
  const existing = new Set<string>();
  const mutants = new Set(rules.known_dirty_mutants);
  for (const receipt of receipts) {
    const { receipt_sha256, ...header } = receipt;
    if (Date.parse(receipt.recorded_at) <= Date.parse(rules.registered_at) ||
        verifiedReceiptHeaders.get(receipt_sha256) !== hashClaimCapsuleReceiptData(header) ||
        existing.has(receipt_sha256) || !Object.hasOwn(rules.stage_snapshot_shas, receipt.stage) ||
        rules.stage_snapshot_shas[receipt.stage] !== receipt.stage_snapshot_sha256 ||
        receipt.dataset_slice_sha256 !== rules.dataset_slice_sha256 ||
        receipt.contention_samples !== 0 || receipt.work_tokens !== rules.fixed_work_tokens ||
        (receipt.control === rules.teacher_baseline && !receipt.unprivileged) ||
        receipt.outcome !== (mutants.has(receipt.control) ? "killed" : "passed")) {
      return refuse("preregistered-receipt-mismatch");
    }
    existing.add(receipt_sha256);
    required.delete(receipt.control);
  }
  if (required.size) return refuse("missing-preregistered-control");
  let previousCorrection = Date.parse(rules.registered_at);
  const receiptTimes = new Map(receipts.map((receipt) => [receipt.receipt_sha256, Date.parse(receipt.recorded_at)]));
  for (const entry of corrections) {
    const at = Date.parse(entry.recorded_at);
    const receiptAt = receiptTimes.get(entry.receipt_sha256);
    if (at <= previousCorrection || receiptAt === undefined || at < receiptAt) return refuse("invalid-correction");
    previousCorrection = at;
  }
  if (prior && !preservesCapsuleHistory(prior, capsule, registeredSha256)) return refuse("capsule-history-rewritten");
  return { ok: true, sha256: hashClaimCapsuleReceiptData(capsule) };
}

function preservesCapsuleHistory(prior: { capsule: unknown; sha256: string }, next: Capsule, registrationPin: string) {
  const decoded = preRegisteredCapsule.safeParse(prior.capsule);
  if (!decoded.success) return false;
  const previous = decoded.data;
  return hashClaimCapsuleReceiptData(previous) === prior.sha256 &&
    hashClaimCapsuleReceiptData(previous.pre_registered_capsule) === registrationPin &&
    hashClaimCapsuleReceiptData(next.receipts.slice(0, previous.receipts.length)) === hashClaimCapsuleReceiptData(previous.receipts) &&
    hashClaimCapsuleReceiptData(next.corrections.slice(0, previous.corrections.length)) === hashClaimCapsuleReceiptData(previous.corrections);
}
