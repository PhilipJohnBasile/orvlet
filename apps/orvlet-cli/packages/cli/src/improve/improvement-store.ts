// Reading and verifying one improvement record in <project>/.orvlet/improvements/<id>/
// (specs/reviewed-agent-improvement.md). Every read verifies the audit chain, the private chain
// head and every artifact hash before anything is used.
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import type { EvaluationCase } from "@orvlet/shared/evaluations";
import { evaluationCaseSchema } from "@orvlet/shared/evaluations";
import { readAuditChain, sha256, verifyPrivateHead } from "./improvement-audit.js";
import {
  IMPROVEMENT_ID_PATTERN,
  improvementEvaluationSchema,
  improvementFeedbackRecordSchema,
  improvementProposalSchema,
  type ImprovementAuditEvent,
  type ImprovementEvaluation,
  type ImprovementFeedbackRecord,
  type ImprovementProposal,
} from "./improvement-schema.js";

export type ImprovementStatus = "proposed" | "evaluated" | "adopted" | "rolled-back";

export interface LoadedImprovement {
  id: string;
  directory: string;
  projectRoot: string;
  feedback: ImprovementFeedbackRecord;
  proposal: ImprovementProposal;
  regressionCase: EvaluationCase;
  regressionCaseText: string;
  base: string;
  candidate: string;
  diff: string;
  chain: ImprovementAuditEvent[];
  evaluations: ImprovementEvaluation[];
  status: ImprovementStatus;
}

export const IMPROVEMENTS_FOLDER = [".orvlet", "improvements"] as const;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export function decodeUtf8(bytes: Uint8Array, label: string): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new Error(`${label} is not UTF-8 text.`);
  }
}

/**
 * Ensures each folder below the project root is a real folder (never a symbolic link) and returns
 * the deepest one. Missing folders are created.
 */
export async function ensureProjectFolder(projectRoot: string, segments: readonly string[]): Promise<string> {
  const root = await realpath(projectRoot);
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    const info = await lstat(current).catch(() => null);
    if (info?.isSymbolicLink()) throw new Error(`${current} is a symbolic link; nothing was written.`);
    if (info && !info.isDirectory()) throw new Error(`${current} is not a folder; nothing was written.`);
    if (!info) await mkdir(current);
  }
  const resolved = await realpath(current);
  if (!resolved.startsWith(`${root}${sep}`)) throw new Error(`${current} is outside the project; nothing was written.`);
  return resolved;
}

export function improvementDirectory(projectRoot: string, id: string): string {
  if (!IMPROVEMENT_ID_PATTERN.test(id)) throw new Error(`Invalid improvement id: ${id}.`);
  return join(projectRoot, ...IMPROVEMENTS_FOLDER, id);
}

/** Writes a new artifact file once and makes it read-only (the audit chain records its hash). */
export async function writeArtifact(directory: string, name: string, content: string | Uint8Array): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, content, { flag: "wx", mode: 0o644 });
  await chmod(path, 0o444);
  return sha256(content);
}

/** Replaces a file atomically (temporary file and rename in the same folder), keeping its mode. */
export async function replaceFileAtomically(path: string, content: string): Promise<void> {
  const mode = (await stat(path)).mode & 0o777;
  const temporary = `${path}.orvlet-improve-${process.pid}.tmp`;
  await writeFile(temporary, content, { flag: "wx", mode });
  await rename(temporary, path);
}

async function readVerified(directory: string, name: string, expected: string | undefined): Promise<Uint8Array> {
  if (!expected) throw new Error(`The proposal does not record ${name}.`);
  const bytes = await readFile(join(directory, name)).catch(() => {
    throw new Error(`${name} is missing from the improvement record.`);
  });
  if (sha256(bytes) !== expected) throw new Error(`${name} was changed after it was recorded.`);
  return bytes;
}

function statusOf(chain: readonly ImprovementAuditEvent[]): ImprovementStatus {
  return chain.at(-1)!.type;
}

export async function loadImprovement(input: {
  projectRoot: string;
  storageRoot: string;
  id: string;
}): Promise<LoadedImprovement> {
  const directory = improvementDirectory(input.projectRoot, input.id);
  const info = await lstat(directory).catch(() => null);
  if (!info) throw new Error(`No improvement ${input.id} in this project.`);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${directory} is not a folder.`);
  const chain = await readAuditChain(directory);
  await verifyPrivateHead({ storageRoot: input.storageRoot, projectRoot: input.projectRoot, id: input.id, events: chain });
  const proposedDetails = chain[0]!.details;
  const proposalBytes = await readVerified(directory, "proposal.json", proposedDetails.proposalSha256 as string | undefined);
  const proposal = improvementProposalSchema.parse(JSON.parse(decodeUtf8(proposalBytes, "proposal.json")));
  if (proposal.id !== input.id) throw new Error("The proposal belongs to another improvement.");
  const files = proposal.files;
  const feedback = improvementFeedbackRecordSchema.parse(
    JSON.parse(decodeUtf8(await readVerified(directory, "feedback.json", files["feedback.json"]), "feedback.json")),
  );
  if (feedback.trajectory) await readVerified(directory, "trajectory.jsonl", files["trajectory.jsonl"]);
  const regressionCaseText = decodeUtf8(await readVerified(directory, "regression-case.json", files["regression-case.json"]), "regression-case.json");
  const regressionCase = evaluationCaseSchema.parse(JSON.parse(regressionCaseText));
  const base = decodeUtf8(await readVerified(directory, "target.base", files["target.base"]), "target.base");
  const candidate = decodeUtf8(await readVerified(directory, "target.candidate", files["target.candidate"]), "target.candidate");
  const diff = decodeUtf8(await readVerified(directory, "change.diff", files["change.diff"]), "change.diff");
  if (sha256(base) !== proposal.baseSha256 || sha256(candidate) !== proposal.candidateSha256) {
    throw new Error("The recorded base or candidate does not match the proposal.");
  }
  const evaluations: ImprovementEvaluation[] = [];
  for (const event of chain.filter((entry) => entry.type === "evaluated")) {
    const name = String(event.details.file);
    const bytes = await readVerified(directory, name, event.details.sha256 as string | undefined);
    evaluations.push(improvementEvaluationSchema.parse(JSON.parse(decodeUtf8(bytes, name))));
  }
  return {
    id: input.id,
    directory,
    projectRoot: input.projectRoot,
    feedback,
    proposal,
    regressionCase,
    regressionCaseText,
    base,
    candidate,
    diff,
    chain,
    evaluations,
    status: statusOf(chain),
  };
}

export async function listImprovementIds(projectRoot: string): Promise<string[]> {
  const entries = await readdir(join(projectRoot, ...IMPROVEMENTS_FOLDER), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && IMPROVEMENT_ID_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/** The current bytes of the target in the project, or null when it is missing. */
export async function readTargetText(projectRoot: string, relativePath: string): Promise<string | null> {
  const path = join(projectRoot, relativePath);
  const info = await lstat(path).catch(() => null);
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`${relativePath} is no longer a regular file.`);
  return decodeUtf8(await readFile(path), relativePath);
}

export function adoptedCaseRelativePath(id: string): string {
  return `.orvlet/evals/improvement-${id}.yaml`;
}
