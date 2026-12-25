// `orvlet claim` (specs/benchmark-claims.md, specs/claim-capsules-and-verifier-receipts.md):
// preregister a benchmark claim or validate/render a pre-registered claim capsule JSON file.
// A light command: local files only; nothing is published and no acceptance is promoted.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { evaluateBenchmarkClaim, renderBenchmarkClaimHistory, type BenchmarkClaimEvaluation } from "@orvlet/shared/benchmark-claim-verdict";
import type { BenchmarkClaimVerdictRecord } from "@orvlet/shared/benchmark-claims";
import { isClaimCapsuleSubcommand, runClaimCapsuleSubcommand } from "./claim-capsule-command.js";
import { isClaimProofCiSubcommand, runClaimProofCiSubcommand } from "./claim-proof-ci-command.js";
import {
  ClaimStoreError,
  addClaimReceipt,
  claimPaths,
  readClaimEvaluationInput,
  readClaimRecords,
  registerClaim,
  writeClaimRecord,
  type ClaimPaths,
} from "./claim-store.js";

const USAGE = `Usage:
  orvlet claim register <rule.json>                       Freeze a decision rule (registeredAt is set now)
  orvlet claim add-receipt <id> <receipt.json> [--control <control-id>]
                                                          Attach a raw Orvlet Engine benchmark receipt
  orvlet claim verify <id> [--record] [--json]            Replay the frozen rule on the raw receipts
  orvlet claim correct <id> --reason <text> [--json]      Record a corrected verdict beside the original
  orvlet claim show <id> [--json]                         The claim, its rule and every recorded verdict
  orvlet claim validate <capsule.json> [--json] [--candidate-revision <rev>] [--public-key-file <pem>] [--require-signature]
                                                          Validate one pre-registered claim capsule file
  orvlet claim render <capsule.json> [--candidate-revision <rev>] [--public-key-file <pem>] [--require-signature]
                                                          Render one valid claim capsule as Markdown
  orvlet claim verify-hardened <bundle.json> [--json] [--public-key-file <pem>] [--tolerance <num>]
                                                          Verify hardened receipts (#3417) and proof-integrity CIs (#3362)
Options: --cwd <dir> (the project; benchmark claims live in .orvlet/claims/<id>/)

Exit codes for verify: 0 supported, 1 refuted or inconclusive, 3 invalid, 2 usage.
Exit codes for validate: 0 cleared, 2 inconclusive, 1 failed (invalid args/file/JSON, stale, refuted, gate violation, or bad Ed25519 signature).
Exit codes for render: 0 rendered, 2 invalid or stale capsule, 1 invalid args or unreadable file.
Exit codes for verify-hardened / proof-ci: 0 passed, 1 verification gate failed, 2 invalid args/file/empty bundle.
Nothing is published: verdicts stay in this project until you publish them yourself.
`;

const EXIT_USAGE = 2;
const EXIT_INVALID = 3;

export interface ClaimCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  cwd: string;
  version: string;
  now?: () => Date;
}

function verdictExit(evaluation: BenchmarkClaimEvaluation): number {
  if (evaluation.verdict === "supported") return 0;
  return evaluation.verdict === "invalid" ? EXIT_INVALID : 1;
}

function formatEvaluation(evaluation: BenchmarkClaimEvaluation): string {
  const value = evaluation.value === null ? "" : ` (median ${evaluation.value}, ${evaluation.includedSamples} samples)`;
  return [`Verdict: ${evaluation.verdict}${value}`, ...evaluation.reasons.map((reason) => `  - ${reason}`), ""].join("\n");
}

function toRecord(
  claimId: string,
  evaluation: BenchmarkClaimEvaluation,
  verifiedAt: Date,
  version: string,
  correction?: { corrects: string; previous: BenchmarkClaimVerdictRecord; reason: string },
): BenchmarkClaimVerdictRecord {
  if (!evaluation.registrationSha256) throw new ClaimStoreError("The claim has no registration to record a verdict against.");
  return {
    object: "orvlet.benchmark-claim-verdict",
    version: 1,
    claimId,
    registrationSha256: evaluation.registrationSha256,
    receiptSha256: [...evaluation.receiptSha256],
    includedSamples: evaluation.includedSamples,
    value: evaluation.value,
    verdict: evaluation.verdict,
    reasons: [...evaluation.reasons],
    verifiedAt: verifiedAt.toISOString(),
    verifierVersion: version,
    ...(correction
      ? { corrects: correction.corrects, previousValue: correction.previous.value, previousVerdict: correction.previous.verdict, reason: correction.reason }
      : {}),
  };
}

async function verify(context: ClaimCommandContext, paths: ClaimPaths, claimId: string, options: { json: boolean; record: boolean }): Promise<number> {
  const now = (context.now ?? (() => new Date()))();
  const evaluation = evaluateBenchmarkClaim(await readClaimEvaluationInput(paths, now));
  let recorded: string | undefined;
  if (options.record) {
    const { records, problems } = await readClaimRecords(paths);
    if (problems.length > 0) throw new ClaimStoreError(problems.join(" "));
    const latest = records.at(-1);
    if (latest) {
      const same = latest.record.verdict === evaluation.verdict && latest.record.value === evaluation.value;
      throw new ClaimStoreError(same ? "This verdict is already recorded." : "A different verdict is already recorded; use `orvlet claim correct` so the original stays visible.");
    }
    recorded = await writeClaimRecord(paths, toRecord(claimId, evaluation, now, context.version), 1);
  }
  const { registration: _registration, ...report } = evaluation;
  context.stdout.write(options.json ? `${JSON.stringify({ ...report, ...(recorded ? { recorded } : {}) })}\n` : `${formatEvaluation(evaluation)}${recorded ? `Recorded verdict ${recorded}.\n` : ""}`);
  return verdictExit(evaluation);
}

async function correct(context: ClaimCommandContext, paths: ClaimPaths, claimId: string, reason: string, json: boolean): Promise<number> {
  const now = (context.now ?? (() => new Date()))();
  const { records, problems } = await readClaimRecords(paths);
  if (problems.length > 0) throw new ClaimStoreError(problems.join(" "));
  const latest = records.at(-1);
  if (!latest) throw new ClaimStoreError("There is no recorded verdict to correct; use `orvlet claim verify --record`.");
  if (latest.nameSha256 !== latest.sha256) throw new ClaimStoreError("The latest recorded verdict does not match its hash; it is not corrected.");
  const evaluation = evaluateBenchmarkClaim(await readClaimEvaluationInput(paths, now));
  if (latest.record.verdict === evaluation.verdict && latest.record.value === evaluation.value) {
    throw new ClaimStoreError("The replay gives the recorded verdict and value; there is nothing to correct.");
  }
  const record = toRecord(claimId, evaluation, now, context.version, { corrects: latest.sha256, previous: latest.record, reason });
  const hash = await writeClaimRecord(paths, record, records.length + 1);
  context.stdout.write(json ? `${JSON.stringify({ ...record, sha256: hash })}\n` : `${formatEvaluation(evaluation)}Recorded correction ${hash}; the original ${latest.sha256} is kept.\n`);
  return 0;
}

async function show(context: ClaimCommandContext, paths: ClaimPaths, json: boolean): Promise<number> {
  const now = (context.now ?? (() => new Date()))();
  const evaluation = evaluateBenchmarkClaim(await readClaimEvaluationInput(paths, now));
  const { records, problems } = await readClaimRecords(paths);
  if (!evaluation.registration || !evaluation.registrationSha256) throw new ClaimStoreError("The claim is not registered or its registration is unreadable.");
  if (json) {
    const { registration, ...replay } = evaluation;
    context.stdout.write(`${JSON.stringify({ registration, records, problems, replay })}\n`);
    return 0;
  }
  context.stdout.write(renderBenchmarkClaimHistory(evaluation.registration, evaluation.registrationSha256, records));
  for (const problem of problems) context.stdout.write(`Problem: ${problem}\n`);
  context.stdout.write(`\nReplay now: ${formatEvaluation(evaluation)}`);
  return 0;
}

export async function runClaimCommand(context: ClaimCommandContext): Promise<number> {
  if (isClaimCapsuleSubcommand(context.argv)) {
    return runClaimCapsuleSubcommand({
      argv: context.argv,
      stdout: context.stdout,
      stderr: context.stderr,
      cwd: context.cwd,
    });
  }
  if (isClaimProofCiSubcommand(context.argv)) {
    return runClaimProofCiSubcommand({
      argv: context.argv,
      stdout: context.stdout,
      stderr: context.stderr,
      cwd: context.cwd,
    });
  }
  let parsed: ReturnType<typeof parseArgs<{ options: { cwd: { type: "string" }; control: { type: "string" }; reason: { type: "string" }; record: { type: "boolean" }; json: { type: "boolean" }; help: { type: "boolean"; short: "h" } }; allowPositionals: true }>>;
  try {
    parsed = parseArgs({
      args: [...context.argv],
      options: { cwd: { type: "string" }, control: { type: "string" }, reason: { type: "string" }, record: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
      allowPositionals: true,
    });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { values, positionals } = parsed;
  const [action, first, second] = positionals;
  if (values.help || !action) {
    (values.help ? context.stdout : context.stderr).write(USAGE);
    return values.help ? 0 : EXIT_USAGE;
  }
  const cwd = resolve(context.cwd, values.cwd ?? ".");
  const now = context.now ?? (() => new Date());
  const usage = (message: string) => {
    context.stderr.write(`${message}\n\n${USAGE}`);
    return EXIT_USAGE;
  };
  try {
    switch (action) {
      case "register": {
        if (!first || second) return usage("Name one rule file.");
        const result = await registerClaim(cwd, await readFile(resolve(cwd, first), "utf8"), now());
        context.stdout.write(`Registered at ${result.registeredAt}; frozen rule sha256 ${result.sha256}.\n`);
        return 0;
      }
      case "add-receipt": {
        if (!first || !second) return usage("Name the claim and one receipt file.");
        const role = values.control ? { kind: "control" as const, controlId: values.control } : { kind: "claim" as const };
        const hash = await addClaimReceipt(claimPaths(cwd, first), resolve(cwd, second), role, now());
        context.stdout.write(`Added ${role.kind} receipt ${hash}.\n`);
        return 0;
      }
      case "verify":
        if (!first || second) return usage("Name one claim.");
        return await verify(context, claimPaths(cwd, first), first, { json: values.json === true, record: values.record === true });
      case "correct":
        if (!first || second) return usage("Name one claim.");
        if (!values.reason?.trim()) return usage("A correction needs --reason.");
        return await correct(context, claimPaths(cwd, first), first, values.reason.trim(), values.json === true);
      case "show":
        if (!first || second) return usage("Name one claim.");
        return await show(context, claimPaths(cwd, first), values.json === true);
      default:
        return usage(`Unknown claim command: ${action}.`);
    }
  } catch (error) {
    if (error instanceof ClaimStoreError) {
      context.stderr.write(`orvlet claim: ${error.message}\n`);
      return 1;
    }
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "EACCES") {
      context.stderr.write(`orvlet claim: ${(error as Error).message}\n`);
      return 1;
    }
    throw error;
  }
}
