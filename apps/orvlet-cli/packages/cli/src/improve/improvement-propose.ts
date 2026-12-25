// `orvlet improve propose`: converts one approved correction into a versioned regression case and
// an append-only instruction change (specs/reviewed-agent-improvement.md, "Propose").
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { EvaluationCase, EvaluationCaseEntry, EvaluationFileProblem } from "@orvlet/shared/evaluations";
import { evaluationCaseSchema } from "@orvlet/shared/evaluations";
import { appendAuditEvent, canonicalJson, sha256 } from "./improvement-audit.js";
import { improvementFeedbackInputSchema, type ImprovementFeedbackRecord, type ImprovementProposal } from "./improvement-schema.js";
import { decodeUtf8, ensureProjectFolder, IMPROVEMENTS_FOLDER, writeArtifact } from "./improvement-store.js";
import { appendOnlyDiff, buildCandidate, isAppendOnly, resolveImprovementTarget } from "./improvement-target.js";

const MAX_FEEDBACK_BYTES = 1024 * 1024;
const MAX_TRAJECTORY_BYTES = 5 * 1024 * 1024;

export interface ImprovementProjectDeps {
  runGit: (cwd: string, args: readonly string[]) => Promise<{ code: number; stdout: string; stderr?: string }>;
  discoverCases: (projectRoot: string) => Promise<{ cases: EvaluationCaseEntry[]; problems: EvaluationFileProblem[] }>;
  now?: () => Date;
}

export function heldOutCaseHash(entry: EvaluationCaseEntry): string {
  return sha256(canonicalJson(entry));
}

export async function resolveCommit(deps: ImprovementProjectDeps, projectRoot: string, ref: string): Promise<string> {
  if (ref.startsWith("-")) throw new Error(`Invalid Git ref: ${ref}.`);
  const result = await deps.runGit(projectRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  const commit = result.stdout.trim();
  if (result.code !== 0 || !/^[0-9a-f]{40,64}$/u.test(commit)) throw new Error(`${ref} is not a commit of this repository.`);
  return commit;
}

function newImprovementId(now: Date): string {
  const day = now.toISOString().slice(0, 10).replaceAll("-", "");
  return `imp-${day}-${randomBytes(4).toString("hex")}`;
}

async function readRegularFile(path: string, limit: number, label: string): Promise<Buffer> {
  const info = await lstat(path).catch(() => null);
  if (!info) throw new Error(`${label} ${path} does not exist.`);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`${label} ${path} must be a regular file.`);
  if (info.size > limit) throw new Error(`${label} ${path} is larger than ${Math.round(limit / 1024 / 1024)} MiB.`);
  return await readFile(path);
}

export interface ProposeResult {
  id: string;
  directory: string;
  diff: string;
  regressionCaseName: string;
}

export async function proposeImprovement(input: {
  projectRoot: string;
  storageRoot: string;
  feedbackPath: string;
  workingDirectory: string;
  deps: ImprovementProjectDeps;
}): Promise<ProposeResult> {
  const now = (input.deps.now ?? (() => new Date()))();
  const feedbackFile = resolve(input.workingDirectory, input.feedbackPath);
  let raw: unknown;
  try {
    raw = JSON.parse(decodeUtf8(await readRegularFile(feedbackFile, MAX_FEEDBACK_BYTES, "The feedback file"), "The feedback file"));
  } catch (error) {
    throw new Error(error instanceof SyntaxError ? `The feedback file is not valid JSON: ${error.message}` : (error as Error).message);
  }
  const parsed = improvementFeedbackInputSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`The feedback file is invalid: ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  const feedback = parsed.data;
  const sourceRevision = feedback.sourceRevision ?? "HEAD";
  const sourceCommit = await resolveCommit(input.deps, input.projectRoot, sourceRevision);
  const target = await resolveImprovementTarget(input.projectRoot, feedback.target);
  const base = decodeUtf8(await readFile(target.absolutePath), target.relativePath);

  const discovery = await input.deps.discoverCases(input.projectRoot);
  if (new Set(feedback.heldOut).size !== feedback.heldOut.length) throw new Error("The held-out case names must be unique.");
  const heldOut = feedback.heldOut.map((name) => {
    const entry = discovery.cases.find((candidate) => candidate.name === name);
    if (!entry) throw new Error(`Unknown held-out case: ${name}.`);
    return entry;
  });

  const id = newImprovementId(now);
  const regressionCaseName = `improvement ${id}`;
  if (discovery.cases.some((entry) => entry.name === regressionCaseName)) throw new Error(`A case named ${regressionCaseName} already exists.`);
  const regressionCase: EvaluationCase = evaluationCaseSchema.parse({
    name: regressionCaseName,
    prompt: feedback.task.prompt,
    fixture: sourceCommit,
    ...(feedback.task.mode ? { mode: feedback.task.mode } : {}),
    ...(feedback.task.timeout ? { timeout: feedback.task.timeout } : {}),
    assertions: feedback.check,
  });
  const instruction = (feedback.instruction ?? feedback.correction).trim();
  const candidate = buildCandidate(base, id, instruction);
  if (!isAppendOnly(base, candidate)) throw new Error("The candidate change is not append-only.");
  const diff = appendOnlyDiff(target.relativePath, base, candidate);

  let trajectory: Buffer | null = null;
  if (feedback.trajectory) {
    trajectory = await readRegularFile(resolve(input.workingDirectory, feedback.trajectory), MAX_TRAJECTORY_BYTES, "The trajectory");
  }

  const parent = await ensureProjectFolder(input.projectRoot, IMPROVEMENTS_FOLDER);
  const directory = join(parent, id);
  await mkdir(directory); // Fails if it exists: an improvement record is never reused.
  try {
    const { trajectory: trajectoryPath, sourceRevision: _ignored, ...rest } = feedback;
    const record: ImprovementFeedbackRecord = {
      ...rest,
      id,
      createdAt: now.toISOString(),
      sourceRevision,
      sourceCommit,
      ...(trajectory && trajectoryPath
        ? { trajectory: { originalPath: resolve(input.workingDirectory, trajectoryPath), sha256: sha256(trajectory), bytes: trajectory.length } }
        : {}),
    };
    const files: Record<string, string> = {};
    files["feedback.json"] = await writeArtifact(directory, "feedback.json", `${JSON.stringify(record, null, 2)}\n`);
    if (trajectory) files["trajectory.jsonl"] = await writeArtifact(directory, "trajectory.jsonl", trajectory);
    const regressionCaseText = `${JSON.stringify(regressionCase, null, 2)}\n`;
    files["regression-case.json"] = await writeArtifact(directory, "regression-case.json", regressionCaseText);
    files["target.base"] = await writeArtifact(directory, "target.base", base);
    files["target.candidate"] = await writeArtifact(directory, "target.candidate", candidate);
    files["change.diff"] = await writeArtifact(directory, "change.diff", diff);
    const proposal: ImprovementProposal = {
      schemaVersion: 1,
      id,
      target: target.relativePath,
      targetKind: target.kind,
      baseSha256: sha256(base),
      candidateSha256: sha256(candidate),
      instruction,
      regressionCaseName,
      regressionCaseSha256: files["regression-case.json"],
      heldOut: heldOut.map((entry) => ({ name: entry.name, file: entry.file, sha256: heldOutCaseHash(entry) })),
      files,
    };
    const proposalSha256 = await writeArtifact(directory, "proposal.json", `${JSON.stringify(proposal, null, 2)}\n`);
    await appendAuditEvent({
      directory,
      storageRoot: input.storageRoot,
      projectRoot: input.projectRoot,
      id,
      chain: [],
      type: "proposed",
      actor: feedback.reviewer,
      details: {
        proposalSha256,
        target: target.relativePath,
        baseSha256: proposal.baseSha256,
        candidateSha256: proposal.candidateSha256,
        sourceCommit,
        regressionCaseSha256: proposal.regressionCaseSha256,
        heldOut: heldOut.length,
      },
      now: () => now,
    });
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return { id, directory, diff, regressionCaseName };
}
