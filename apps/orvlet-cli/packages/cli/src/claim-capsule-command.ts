// `orvlet claim validate <file> [--json] [--candidate-revision <rev>] [--holdout-sha256 <hex>] [--public-key-file <pem>] [--require-signature]`
// and `orvlet claim render <file>` (specs/claim-capsules-and-verifier-receipts.md):
// offline validation and GitHub-flavored Markdown rendering of pre-registered claim capsules.
// Reads one local JSON file (max 64 MiB) plus optional Ed25519 SPKI PEM key files; no runtime, no model, no network, no writes.
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  classifyClaimCapsuleGateStatus,
  renderClaimCapsuleMarkdown,
  validateClaimCapsule,
  type ClaimCapsule,
  type ClaimCapsuleGateStatus,
  type ClaimCapsuleValidationFinding,
  type ClaimCapsuleValidationResult,
  type ClaimHoldoutLabelsIsolationProbe as HoldoutLabelsIsolationProbe,
} from "@orvlet/shared/claim-capsule";
import type { VerifierReceiptPolicy } from "@orvlet/shared/verifier-receipt";
import { runStandalonePreRegisteredCapsuleValidate } from "./claim-staging-snapshot.js";

const MAX_CAPSULE_BYTES = 64 * 1024 * 1024;
const MAX_PUBLIC_KEY_BYTES = 64 * 1024;
const MAX_RANKER_FILE_BYTES = 2 * 1024 * 1024;

export const CLAIM_CAPSULE_USAGE = `Usage:
  orvlet claim validate <capsule.json> [--json] [--candidate-revision <rev>] [--holdout-sha256 <hex>] [--holdout-labels-path <path>] [--public-key-file <pem>]... [--ranker-file <path>]... [--require-signature] [--registered-sha256 <hex>] [--verified-headers-file <path>] [--prior-capsule-file <path>] [--prior-sha256 <hex>] [--cwd <dir>]
  orvlet claim render <capsule.json> [--candidate-revision <rev>] [--holdout-sha256 <hex>] [--holdout-labels-path <path>] [--public-key-file <pem>]... [--ranker-file <path>]... [--require-signature] [--cwd <dir>]

Validate or render one pre-registered claim capsule JSON file offline (at most 64 MiB).
--holdout-labels-path checks that the holdout labels are outside the repository and working folder, not group/world-writable and not world-readable.
Exit codes for validate: 0 cleared, 2 inconclusive, 1 failed (invalid args/file/JSON, stale, refuted/not_cleared/superseded, gate violation, or bad Ed25519 signature).
Exit codes for render: 0 rendered, 2 invalid or stale capsule, 1 invalid arguments or unreadable file.
`;

export interface ClaimCapsuleCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  cwd: string;
}

/** True when `argv` invokes the capsule `validate` or `render` subcommand (even if `--cwd` precedes it). */
export function isClaimCapsuleSubcommand(argv: readonly string[]): boolean {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--cwd") {
      index += 1;
      continue;
    }
    if (token.startsWith("--cwd=")) continue;
    if (token.startsWith("-")) continue;
    return token === "validate" || token === "render";
  }
  return false;
}

function writeValidateJsonError(
  stdout: NodeJS.WritableStream,
  file: string | null,
  code: string,
  message: string,
): void {
  const violation: ClaimCapsuleValidationFinding = { code, message };
  stdout.write(
    `${JSON.stringify(
      {
        status: "failed",
        capsule_sha256: null,
        checks: {},
        violations: [violation],
        file,
        sha256: null,
        valid: false,
        state: null,
        effectiveStatus: "invalid",
        stale: false,
        findings: [violation],
        reasons: [code],
      },
      null,
      2,
    )}\n`,
  );
}

async function readCapsuleJson(
  path: string,
): Promise<{ parsed: unknown; rawText: string; sha256: string } | { errorCode: string; errorMessage: string }> {
  let text: string;
  try {
    const info = await stat(path);
    if (!info.isFile()) throw Object.assign(new Error("not a file"), { code: "ENOTFILE" });
    if (info.size > MAX_CAPSULE_BYTES) {
      return { errorCode: "capsule_too_large", errorMessage: "The claim capsule file is larger than 64 MiB." };
    }
    text = await readFile(path, "utf8");
  } catch {
    return { errorCode: "unreadable_capsule_file", errorMessage: `Cannot read ${JSON.stringify(path)} as a claim capsule file.` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { errorCode: "invalid_json", errorMessage: `Cannot parse ${JSON.stringify(path)} as JSON.` };
  }
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  return { parsed, rawText: text, sha256 };
}

async function readPublicKeyFiles(
  paths: readonly string[],
  baseDir: string,
): Promise<{ keys: string[] } | { errorCode: string; errorMessage: string }> {
  const keys: string[] = [];
  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      return { errorCode: "invalid_arguments", errorMessage: "--public-key-file must be a non-empty file path." };
    }
    const keyPath = resolve(baseDir, trimmed);
    try {
      const info = await stat(keyPath);
      if (!info.isFile()) throw new Error("not a file");
      if (info.size > MAX_PUBLIC_KEY_BYTES) {
        return { errorCode: "unreadable_public_key_file", errorMessage: `Public key file ${JSON.stringify(keyPath)} exceeds 64 KiB.` };
      }
      const contents = await readFile(keyPath, "utf8");
      if (!contents.trim()) {
        return { errorCode: "unreadable_public_key_file", errorMessage: `Public key file ${JSON.stringify(keyPath)} is empty.` };
      }
      keys.push(contents);
    } catch {
      return { errorCode: "unreadable_public_key_file", errorMessage: `Cannot read public key file ${JSON.stringify(keyPath)}.` };
    }
  }
  return { keys };
}

async function readRankerFiles(
  paths: readonly string[],
  baseDir: string,
): Promise<{ sources: Record<string, string> } | { errorCode: string; errorMessage: string }> {
  const sources: Record<string, string> = {};
  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      return { errorCode: "invalid_arguments", errorMessage: "--ranker-file must be a non-empty file path." };
    }
    const resolved = resolve(baseDir, trimmed);
    try {
      const info = await stat(resolved);
      if (!info.isFile()) throw new Error("not a file");
      if (info.size > MAX_RANKER_FILE_BYTES) {
        return { errorCode: "unreadable_ranker_file", errorMessage: `Ranker file ${JSON.stringify(resolved)} exceeds 2 MiB.` };
      }
      sources[trimmed] = await readFile(resolved, "utf8");
    } catch {
      return { errorCode: "unreadable_ranker_file", errorMessage: `Cannot read ranker file ${JSON.stringify(resolved)}.` };
    }
  }
  return { sources };
}

function isWithinPath(child: string, parent: string): boolean {
  const fromParent = relative(parent, child);
  return fromParent === "" || (!fromParent.startsWith("..") && !isAbsolute(fromParent));
}

/** The nearest enclosing Git checkout of `start` (a `.git` file or folder). */
async function findRepositoryRoot(start: string): Promise<string | undefined> {
  let current = start;
  for (;;) {
    try {
      await stat(join(current, ".git"));
      return current;
    } catch {
      const parent = dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

/** Agent-readable roots: the working folder and its enclosing repository, real paths only. */
async function agentReadableRoots(baseDir: string): Promise<string[]> {
  const workspace = await realpath(baseDir).catch(() => baseDir);
  const repository = await findRepositoryRoot(workspace);
  return [...new Set([workspace, ...(repository ? [repository] : [])])];
}

/**
 * `--holdout-labels-path`: the labels must be a regular file outside the repository and the agent's
 * working folder, not group/world-writable (nor in a world-writable folder) and not world-readable.
 */
async function probeHoldoutLabels(
  rawPath: string,
  baseDir: string,
  roots: readonly string[],
): Promise<{ probe: HoldoutLabelsIsolationProbe } | { errorCode: string; errorMessage: string }> {
  const trimmed = rawPath.trim();
  if (!trimmed) return { errorCode: "invalid_arguments", errorMessage: "--holdout-labels-path must be a non-empty file path." };
  const requested = resolve(baseDir, trimmed);
  try {
    const labelsPath = await realpath(requested);
    const info = await stat(labelsPath);
    if (!info.isFile()) throw new Error("not a file");
    const folder = await stat(dirname(labelsPath));
    const workspace = roots[0];
    const repository = roots.at(-1);
    return {
      probe: {
        labelsPath,
        insideRepository: roots.length > 1 && repository !== undefined && isWithinPath(labelsPath, repository),
        insideAgentWorkspace: workspace !== undefined && isWithinPath(labelsPath, workspace),
        groupOrWorldWritable: (info.mode & 0o022) !== 0 || (folder.mode & 0o002) !== 0,
        worldReadable: (info.mode & 0o004) !== 0,
      },
    };
  } catch {
    return { errorCode: "unreadable_holdout_labels", errorMessage: `Cannot inspect holdout labels ${JSON.stringify(requested)}.` };
  }
}

function buildGateViolations(
  result: ClaimCapsuleValidationResult,
  status: ClaimCapsuleGateStatus,
): readonly ClaimCapsuleValidationFinding[] {
  if (result.findings.length > 0) return result.findings;
  if (status !== "failed") return [];
  if (result.effectiveStatus === "not_cleared") {
    return [{ code: "verdict_not_cleared", message: "Claim capsule verdict outcome is not_cleared.", field: "verdict.outcome" }];
  }
  if (result.effectiveStatus === "refuted") {
    return [{ code: "verdict_refuted", message: "Claim capsule verdict outcome is refuted.", field: "verdict.outcome" }];
  }
  if (result.effectiveStatus === "superseded") {
    return [{ code: "capsule_superseded", message: "Claim capsule has been superseded.", field: "supersededBy" }];
  }
  return [{ code: "gate_failed", message: `Claim capsule did not clear gate (${result.effectiveStatus}).` }];
}

function gateStatusExitCode(status: ClaimCapsuleGateStatus): number {
  if (status === "cleared") return 0;
  if (status === "inconclusive") return 2;
  return 1;
}

const CLAIM_CAPSULE_PARSE_OPTIONS = {
  cwd: { type: "string" },
  json: { type: "boolean" },
  "candidate-revision": { type: "string" },
  "holdout-sha256": { type: "string" },
  "holdout-labels-path": { type: "string" },
  "public-key-file": { type: "string", multiple: true },
  "ranker-file": { type: "string", multiple: true },
  "require-signature": { type: "boolean" },
  "registered-sha256": { type: "string" },
  "verified-headers-file": { type: "string" },
  "prior-capsule-file": { type: "string" },
  "prior-sha256": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

export async function runClaimCapsuleSubcommand(context: ClaimCapsuleCommandContext): Promise<number> {
  const wantsJsonValidate = context.argv.includes("--json") && context.argv.includes("validate");
  let parsedArgs: ReturnType<typeof parseArgs<{ options: typeof CLAIM_CAPSULE_PARSE_OPTIONS; allowPositionals: true }>>;
  try {
    parsedArgs = parseArgs({
      args: [...context.argv],
      options: CLAIM_CAPSULE_PARSE_OPTIONS,
      allowPositionals: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJsonValidate) writeValidateJsonError(context.stdout, null, "invalid_arguments", message);
    context.stderr.write(`${message}\n\n${CLAIM_CAPSULE_USAGE}`);
    return 1;
  }

  const { values, positionals } = parsedArgs;
  const [action, fileArg, extra] = positionals;
  if (values.help) {
    context.stdout.write(CLAIM_CAPSULE_USAGE);
    return 0;
  }
  if ((action !== "validate" && action !== "render") || !fileArg || extra !== undefined) {
    if (action === "validate" && values.json) {
      writeValidateJsonError(context.stdout, null, "invalid_arguments", "Expected exactly one claim capsule file path.");
    }
    context.stderr.write(CLAIM_CAPSULE_USAGE);
    return 1;
  }
  if (action === "render" && values.json) {
    context.stderr.write(`orvlet claim render does not accept --json.\n\n${CLAIM_CAPSULE_USAGE}`);
    return 1;
  }
  if (values["candidate-revision"] !== undefined && !values["candidate-revision"].trim()) {
    const message = "--candidate-revision must be non-empty.";
    if (action === "validate" && values.json) writeValidateJsonError(context.stdout, null, "invalid_arguments", message);
    context.stderr.write(`${message}\n\n${CLAIM_CAPSULE_USAGE}`);
    return 1;
  }

  const baseDir = resolve(context.cwd, values.cwd ?? ".");
  const filePath = resolve(baseDir, fileArg);
  const loaded = await readCapsuleJson(filePath);
  if ("errorCode" in loaded) {
    if (action === "validate" && values.json) {
      writeValidateJsonError(context.stdout, filePath, loaded.errorCode, loaded.errorMessage);
    }
    context.stderr.write(`${loaded.errorMessage}\n`);
    return 1;
  }

  // Row #3417: standalone RFC-V02 `pre_registered_capsule` document validation via `verifier-receipt-hardening`.
  if (action === "validate" && typeof loaded.parsed === "object" && loaded.parsed !== null && !Array.isArray(loaded.parsed) && "pre_registered_capsule" in loaded.parsed) {
    return await runStandalonePreRegisteredCapsuleValidate({
      baseDir,
      filePath,
      parsed: loaded.parsed,
      fileSha256: loaded.sha256,
      json: Boolean(values.json),
      ...(values["registered-sha256"] !== undefined ? { registeredSha256: values["registered-sha256"] } : {}),
      ...(values["verified-headers-file"] !== undefined ? { verifiedHeadersFile: values["verified-headers-file"] } : {}),
      ...(values["prior-capsule-file"] !== undefined ? { priorCapsuleFile: values["prior-capsule-file"] } : {}),
      ...(values["prior-sha256"] !== undefined ? { priorSha256: values["prior-sha256"] } : {}),
      stdout: context.stdout,
      stderr: context.stderr,
      writeJsonError: (file, code, message) => writeValidateJsonError(context.stdout, file, code, message),
    });
  }

  const keyLoad = await readPublicKeyFiles(values["public-key-file"] ?? [], baseDir);
  if ("errorCode" in keyLoad) {
    if (action === "validate" && values.json) {
      writeValidateJsonError(context.stdout, filePath, keyLoad.errorCode, keyLoad.errorMessage);
    }
    context.stderr.write(`${keyLoad.errorMessage}\n`);
    return 1;
  }

  const rankerLoad = await readRankerFiles(values["ranker-file"] ?? [], baseDir);
  if ("errorCode" in rankerLoad) {
    if (action === "validate" && values.json) {
      writeValidateJsonError(context.stdout, filePath, rankerLoad.errorCode, rankerLoad.errorMessage);
    }
    context.stderr.write(`${rankerLoad.errorMessage}\n`);
    return 1;
  }

  const roots = await agentReadableRoots(baseDir);
  let holdoutIsolation: HoldoutLabelsIsolationProbe | undefined;
  if (values["holdout-labels-path"] !== undefined) {
    const labels = await probeHoldoutLabels(values["holdout-labels-path"], baseDir, roots);
    if ("errorCode" in labels) {
      if (action === "validate" && values.json) {
        writeValidateJsonError(context.stdout, filePath, labels.errorCode, labels.errorMessage);
      }
      context.stderr.write(`${labels.errorMessage}\n`);
      return 1;
    }
    holdoutIsolation = labels.probe;
  }

  const expectedCandidateRevision = values["candidate-revision"]?.trim();
  const verifierPolicy: VerifierReceiptPolicy | undefined =
    keyLoad.keys.length > 0 || values["require-signature"] || expectedCandidateRevision
      ? {
          ...(values["require-signature"] ? { requireSignature: true } : {}),
          ...(keyLoad.keys.length > 0 ? { trustedPublicKeys: keyLoad.keys } : {}),
          ...(expectedCandidateRevision ? { expectedCandidateRevision } : {}),
        }
      : undefined;

  const result = validateClaimCapsule(loaded.parsed, {
    rawCapsuleJson: loaded.rawText,
    ...(values["holdout-sha256"] !== undefined ? { expectedHoldoutSha256: values["holdout-sha256"] } : {}),
    ...(Object.keys(rankerLoad.sources).length > 0 ? { rankerSources: rankerLoad.sources } : {}),
    ...(holdoutIsolation ? { holdoutIsolation } : {}),
    agentReadableRoots: roots,
    ...(expectedCandidateRevision ? { expectedCandidateRevision } : {}),
    ...(verifierPolicy ? { verifierPolicy } : {}),
  });

  if (action === "validate") {
    const status = classifyClaimCapsuleGateStatus(result);
    const violations = buildGateViolations(result, status);
    if (values.json) {
      context.stdout.write(
        `${JSON.stringify(
          {
            status,
            capsule_sha256: loaded.sha256,
            checks: result.checks,
            violations,
            file: filePath,
            sha256: loaded.sha256,
            valid: result.valid,
            state: result.state,
            effectiveStatus: result.effectiveStatus,
            stale: result.stale,
            findings: result.findings,
            reasons: result.reasons,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      const label = status === "cleared" ? "CLEARED" : status === "inconclusive" ? "INCONCLUSIVE" : "FAILED";
      context.stdout.write(`${JSON.stringify(filePath)}: ${label} (${result.effectiveStatus}); ${violations.length} violation(s).\n`);
      for (const violation of violations) {
        const where = violation.field ? ` (${violation.field})` : "";
        context.stdout.write(`[${violation.code}]${where}: ${violation.message}\n`);
      }
    }
    return gateStatusExitCode(status);
  }

  if (!result.valid) {
    context.stderr.write(`Cannot render invalid claim capsule (${result.effectiveStatus}):\n`);
    for (const finding of result.findings) {
      const where = finding.field ? ` (${finding.field})` : "";
      context.stderr.write(`  - [${finding.code}]${where}: ${finding.message}\n`);
    }
    return 2;
  }

  context.stdout.write(renderClaimCapsuleMarkdown(loaded.parsed as ClaimCapsule));
  return 0;
}
