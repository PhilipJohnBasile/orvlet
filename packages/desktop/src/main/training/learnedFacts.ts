// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Main's side of learned facts (row 1639, specs/learned-facts-row-1639.md). One worker process per
 * operation (`orvlet_train.py facts <create-bank|learn|remove> <request.json>`), started through the same
 * supervised training process (own process group, offline environment). Main keeps no fact state of its
 * own: the bank folder is the single source of truth and every view is read from it.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  describeLearnedFactRejection,
  LEARNED_FACTS_ANCHORS,
  LEARNED_FACTS_PROBES,
  learnedFactLearnResultSchema,
  learnedFactRemoveResultSchema,
  learnedFactsAdapterId,
  learnedFactsBankFileSchema,
  type LearnedFactInput,
  type LearnedFactsView,
} from "@orvlet/shared/train-and-export";
import { trainingChildEnvironment, type StartTrainingProcess } from "./trainingProcess.js";

export interface LearnedFactsDeps {
  readonly startProcess: StartTrainingProcess;
  readonly workerScript: string;
  readonly env: NodeJS.ProcessEnv;
  /** `{trainingRoot}/learned-facts` */
  readonly root: string;
  /** `{dataRoot}/adapters/<id>` */
  readonly adapterDirectory: (id: string) => string;
}

export interface LearnedFactsModel {
  readonly id: string;
  readonly path: string;
}

function bankDirectory(deps: LearnedFactsDeps, model: string): string {
  return join(deps.root, learnedFactsAdapterId(model));
}

/** Reads the bank as Main shows it; a missing bank is an empty view. */
export async function readLearnedFacts(deps: LearnedFactsDeps, model: string, lastOutcome?: string): Promise<LearnedFactsView> {
  let raw: string | undefined;
  try {
    raw = await readFile(join(bankDirectory(deps, model), "bank.json"), "utf8");
  } catch {
    raw = undefined;
  }
  const bank = raw === undefined ? undefined : learnedFactsBankFileSchema.parse(JSON.parse(raw));
  const facts = (bank?.facts ?? []).map((fact) => ({
    id: fact.id,
    statement: fact.statement,
    question: fact.question,
    answer: fact.answer,
    checkQuestions: fact.checkQuestions,
    learnedAt: fact.learnedAt,
    ...(fact.probeResults ? { probeResults: fact.probeResults } : {}),
  }));
  return {
    model,
    bankExists: bank !== undefined,
    facts,
    rejected: (bank?.rejected ?? []).map((entry) => ({ factId: entry.factId, reasons: entry.reasons, probesChanged: entry.probesChanged.length, at: entry.at })),
    servedAdapterId: facts.length > 0 ? learnedFactsAdapterId(model) : null,
    ...(lastOutcome ? { lastOutcome } : {}),
  };
}

async function runOperation(deps: LearnedFactsDeps, python: string, operation: string, request: Record<string, unknown>): Promise<unknown> {
  const directory = join(deps.root, "requests");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stamp = `${operation}-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const requestPath = join(directory, `${stamp}.json`);
  const resultPath = join(directory, `${stamp}.result.json`);
  await writeFile(requestPath, JSON.stringify({ ...request, resultPath }, null, 2), { mode: 0o600 });
  let error: string | undefined;
  const child = deps.startProcess({
    command: python,
    args: ["-E", "-s", "-B", deps.workerScript, "facts", operation, requestPath],
    cwd: directory,
    env: trainingChildEnvironment(deps.env),
    logFile: join(directory, "worker.log"),
    onLine: (line) => {
      try {
        const event = JSON.parse(line) as { event?: unknown; message?: unknown };
        if (event.event === "error" && typeof event.message === "string") error = event.message;
      } catch {
        // Not an event line.
      }
    },
  });
  const exit = await child.exited;
  try {
    if (exit.spawnError) throw new Error(`${python} could not be started: ${exit.spawnError}`);
    if (exit.code !== 0) throw new Error(error ?? `The learned-facts worker ended without finishing (exit code ${exit.code ?? "unknown"}).`);
    return JSON.parse(await readFile(resultPath, "utf8"));
  } finally {
    await rm(requestPath, { force: true });
    await rm(resultPath, { force: true });
  }
}

/** Learns one fact the user approved; creates the model's bank (base answers to the probes) first if needed. */
export async function learnFact(deps: LearnedFactsDeps, python: string, model: LearnedFactsModel, fact: LearnedFactInput): Promise<LearnedFactsView> {
  const bank = bankDirectory(deps, model.id);
  const adapterDirectory = deps.adapterDirectory(learnedFactsAdapterId(model.id));
  const common = { bankDirectory: bank, modelPath: model.path, adapterDirectory };
  if (!(await readLearnedFacts(deps, model.id)).bankExists) {
    await runOperation(deps, python, "create-bank", { ...common, catalogId: model.id, probes: LEARNED_FACTS_PROBES, anchors: LEARNED_FACTS_ANCHORS });
  }
  const id = `fact-${randomBytes(6).toString("hex")}`;
  const result = learnedFactLearnResultSchema.parse(await runOperation(deps, python, "learn", { ...common, fact: { id, ...fact } }));
  const outcome = result.accepted
    ? `Learned: the model answered all ${result.recall.length} check questions with "${fact.answer}" and every neighbouring question kept its answer.`
    : describeLearnedFactRejection(result.reasons, result.probesChanged.length);
  return readLearnedFacts(deps, model.id, outcome);
}

/** Removes one fact: the served adapter is rebuilt without it (or deleted when no fact is left). */
export async function removeLearnedFact(deps: LearnedFactsDeps, python: string, model: LearnedFactsModel, factId: string): Promise<LearnedFactsView> {
  const bank = bankDirectory(deps, model.id);
  const adapterDirectory = deps.adapterDirectory(learnedFactsAdapterId(model.id));
  const result = learnedFactRemoveResultSchema.parse(await runOperation(deps, python, "remove", { bankDirectory: bank, modelPath: model.path, adapterDirectory, factId }));
  const restored = result.allCheckAnswersRestored ? "Its check questions get the base model's answers again." : "Some of its check questions still differ from the base model's answers.";
  return readLearnedFacts(deps, model.id, `Removed. ${restored}${result.facts === 0 ? " No learned facts remain; the model is the base model." : ""}`);
}
