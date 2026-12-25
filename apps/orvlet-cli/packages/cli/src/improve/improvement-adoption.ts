// Explicit adoption and rollback of a reviewed improvement (specs/reviewed-agent-improvement.md,
// "Adopt (explicit) and Roll back"). Only the target and the regression case file are written;
// nothing is committed, pushed or published, and no setting or permission changes.
import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appendAuditEvent, sha256 } from "./improvement-audit.js";
import type { ImprovementEvaluation } from "./improvement-schema.js";
import {
  adoptedCaseRelativePath,
  ensureProjectFolder,
  readTargetText,
  replaceFileAtomically,
  type LoadedImprovement,
} from "./improvement-store.js";

/** The latest evaluation, when it passed its gate for exactly the recorded base and candidate. */
export function adoptableEvaluation(improvement: LoadedImprovement): ImprovementEvaluation | null {
  const latest = improvement.evaluations.at(-1);
  if (!latest?.gate.passed) return null;
  if (latest.baseSha256 !== improvement.proposal.baseSha256 || latest.candidateSha256 !== improvement.proposal.candidateSha256) {
    return null;
  }
  return latest;
}

export async function adoptImprovement(input: {
  improvement: LoadedImprovement;
  storageRoot: string;
  reviewer: string;
  now?: () => Date;
}): Promise<{ target: string; caseFile: string }> {
  const { improvement } = input;
  if (improvement.status === "adopted") throw new Error(`${improvement.id} is already adopted.`);
  if (improvement.status === "proposed") throw new Error(`${improvement.id} has not been evaluated; run orvlet improve evaluate first.`);
  const evaluation = adoptableEvaluation(improvement);
  if (!evaluation) {
    throw new Error(`The latest evaluation of ${improvement.id} did not pass the held-out gate; the change cannot be adopted.`);
  }
  const target = improvement.proposal.target;
  const current = await readTargetText(improvement.projectRoot, target);
  if (current === null || sha256(current) !== improvement.proposal.baseSha256) {
    throw new Error(`${target} changed since the proposal; nothing was adopted. Propose the correction again against the current file.`);
  }
  const caseFile = adoptedCaseRelativePath(improvement.id);
  const evalsFolder = await ensureProjectFolder(improvement.projectRoot, [".orvlet", "evals"]);
  const casePath = join(evalsFolder, `improvement-${improvement.id}.yaml`);
  if (await lstat(casePath).catch(() => null)) throw new Error(`${caseFile} already exists; nothing was adopted.`);

  await writeFile(casePath, improvement.regressionCaseText, { flag: "wx" });
  try {
    await replaceFileAtomically(join(improvement.projectRoot, target), improvement.candidate);
  } catch (error) {
    await rm(casePath, { force: true }).catch(() => undefined);
    throw error;
  }
  const written = await readTargetText(improvement.projectRoot, target);
  if (written === null || sha256(written) !== improvement.proposal.candidateSha256) {
    throw new Error(`${target} does not hold the adopted change after writing; check the file.`);
  }
  await appendAuditEvent({
    directory: improvement.directory,
    storageRoot: input.storageRoot,
    projectRoot: improvement.projectRoot,
    id: improvement.id,
    chain: improvement.chain,
    type: "adopted",
    actor: input.reviewer,
    details: {
      target,
      targetBeforeSha256: improvement.proposal.baseSha256,
      targetAfterSha256: improvement.proposal.candidateSha256,
      evaluation: evaluation.sequence,
      caseFile,
      caseFileSha256: sha256(improvement.regressionCaseText),
    },
    ...(input.now ? { now: input.now } : {}),
  });
  return { target, caseFile };
}

export async function rollbackImprovement(input: {
  improvement: LoadedImprovement;
  storageRoot: string;
  reviewer: string;
  now?: () => Date;
}): Promise<{ target: string; caseFileRemoved: boolean }> {
  const { improvement } = input;
  if (improvement.status !== "adopted") throw new Error(`${improvement.id} is not adopted; there is nothing to roll back.`);
  const target = improvement.proposal.target;
  const current = await readTargetText(improvement.projectRoot, target);
  if (current === null || sha256(current) !== improvement.proposal.candidateSha256) {
    throw new Error(`${target} was edited after adoption; rolling back would discard those edits. Nothing was changed.`);
  }
  await replaceFileAtomically(join(improvement.projectRoot, target), improvement.base);
  const restored = await readTargetText(improvement.projectRoot, target);
  if (restored === null || sha256(restored) !== improvement.proposal.baseSha256) {
    throw new Error(`${target} does not hold the prior content after rollback; check the file.`);
  }
  const casePath = join(improvement.projectRoot, adoptedCaseRelativePath(improvement.id));
  const caseBytes = await readFile(casePath).catch(() => null);
  const caseFileRemoved = caseBytes !== null && sha256(caseBytes) === sha256(improvement.regressionCaseText);
  if (caseFileRemoved) await rm(casePath);
  await appendAuditEvent({
    directory: improvement.directory,
    storageRoot: input.storageRoot,
    projectRoot: improvement.projectRoot,
    id: improvement.id,
    chain: improvement.chain,
    type: "rolled-back",
    actor: input.reviewer,
    details: {
      target,
      targetBeforeSha256: improvement.proposal.candidateSha256,
      targetAfterSha256: improvement.proposal.baseSha256,
      caseFileRemoved,
    },
    ...(input.now ? { now: input.now } : {}),
  });
  return { target, caseFileRemoved };
}
