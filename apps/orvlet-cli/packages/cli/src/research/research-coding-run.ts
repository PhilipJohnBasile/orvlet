// `orvlet research code <project.json>` (specs/qualitative-research-coding.md): applies one saved
// natural-language rubric to a fixed corpus of text and image items, one model request per item
// through the ordinary provider adapter, and writes structured scores with per-item source
// evidence, uncertainty and failures next to held-out human-label agreement. The journal keeps
// every finished request so a restart never repeats paid work. Exit 0 = every item coded,
// 1 = any item failed or the run was cancelled or stopped, 2 = a refusal (nothing is sent).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { OFFLINE_ERROR_MESSAGE } from "@orvlet/shared/offline-mode";
import {
  RESEARCH_CODING_ITEM_TIMEOUT_MS,
  RESEARCH_CODING_JSON_PROTOCOL,
  RESEARCH_CODING_REPORT_FORMAT,
  canonicalJson,
  codingOutputContract,
  codingQuestion,
  researchCodingJsonLineSchema,
  researchCodingProjectSchema,
  type ResearchCodingEntry,
  type ResearchCodingIdentity,
  type ResearchCodingJsonLine,
} from "@orvlet/shared/research-coding";
import { compareCodingLabels } from "@orvlet/shared/research-coding-agreement";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";
import { resolveCliCwd } from "../cwd.js";
import { resolveUserPath, sha256File, sha256Text } from "../eval-experiment-report.js";
import { confirmServedWeights } from "../eval-experiment-weights.js";
import { openHeadlessApp, type OpenedHeadlessApp } from "../headless-app.js";
import {
  RESEARCH_CODING_USAGE,
  ResearchRefusal,
  appendJournal,
  errorMessage,
  failure,
  isImageInputUnsupported,
  isJournaled,
  isOfflineRefusal,
  isRequestCounted,
  loadItems,
  loadLabels,
  parseResearchCodingArgs,
  readJournal,
  type ResearchCodingCommandInput,
} from "./research-coding-inputs.js";
import { codingEntryFromReply, requestCoding, type StructuredOutputMode } from "./research-coding-request.js";
import { compareRerun, formatRate, loadEarlierReport, summarize } from "./research-coding-report.js";

const EXIT_CODED = 0;
const EXIT_INCOMPLETE = 1;
const EXIT_REFUSAL = 2;

interface RunCounters {
  requestsSent: number;
  resumed: number;
  journalIgnored: number;
  structuredOutput: StructuredOutputMode;
  model: string;
}

function parseModelId(id: string): { providerId: string; modelId: string } {
  const index = id.indexOf("/");
  return { providerId: id.slice(0, index), modelId: id.slice(index + 1) };
}

function emitLine(ctx: RunContext, json: boolean, line: ResearchCodingJsonLine): void {
  if (!json) return;
  ctx.stdout.write(`${JSON.stringify(researchCodingJsonLineSchema.parse(line))}\n`);
}

function emitItem(ctx: RunContext, json: boolean, entry: ResearchCodingEntry): void {
  emitLine(ctx, json, {
    protocol: RESEARCH_CODING_JSON_PROTOCOL,
    type: "item",
    id: entry.id,
    status: entry.status,
    ...(entry.failure ? { failure: entry.failure.reason } : {}),
  });
}

export async function runResearchCodingCommand(
  ctx: RunContext,
  input: ResearchCodingCommandInput,
  deps: RunDependencies,
  version: string,
): Promise<number> {
  let opened: OpenedHeadlessApp | undefined;
  try {
    if (input.help === true) {
      ctx.stdout.write(`${RESEARCH_CODING_USAGE}\n`);
      return EXIT_CODED;
    }
    if (input.positionals.length !== 1) throw new ResearchRefusal("research code takes exactly one project file.");
    const workingDirectory = resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: input.cwd });
    const projectPath = resolve(workingDirectory, input.positionals[0]!);
    const projectDir = dirname(projectPath);
    let projectJson: unknown;
    try {
      projectJson = JSON.parse(await readFile(projectPath, "utf8"));
    } catch (error) {
      throw new ResearchRefusal(`The project file ${projectPath} could not be read: ${errorMessage(error)}`);
    }
    const parsedProject = researchCodingProjectSchema.safeParse(projectJson);
    if (!parsedProject.success) {
      throw new ResearchRefusal(`The project file is invalid:\n${parsedProject.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("\n")}`);
    }
    const project = parsedProject.data;

    // Sources, labels, rubric and contract hashes: every input the report claims to have used.
    const loaded = await loadItems(project, projectDir);
    const corpusSha256 = sha256Text(
      canonicalJson(loaded.map((entry) => ({ id: entry.item.id, sourceSha256: entry.sourceSha256 }))),
    );
    const rubricSha256 = sha256Text(canonicalJson(project.rubric));
    const projectSha256 = sha256Text(canonicalJson(projectJson));
    const labelsPath = project.labels ? resolveUserPath(project.labels, projectDir) : undefined;
    const labelsResult = labelsPath ? await loadLabels(labelsPath) : undefined;
    const contract = codingOutputContract(project.rubric.codes);
    const outputContractSha256 = sha256Text(canonicalJson(contract.jsonSchema));

    const outPath = resolve(workingDirectory, input.out ?? `${project.name}-coding.json`);
    const journalPath = `${outPath}.journal.jsonl`;

    // The model run needs the provider registry; a model that is not configured refuses here.
    opened = await openHeadlessApp({
      deps,
      options: { force: false, json: input.json, noColor: true, verbose: false },
      version,
      workingDirectory: projectDir,
      model: project.model.id,
    });
    const selectionBase = parseModelId(project.model.id);
    const selection = opened.app.completeModelSelection?.(selectionBase) ?? selectionBase;
    const modelOption = opened.app
      .listModels()
      .find((option) => option.ref.providerId === selectionBase.providerId && option.ref.modelId === selectionBase.modelId);
    if (!modelOption) throw new ResearchRefusal(`The model ${project.model.id} is not configured in Orvlet.`);
    const supportsImage = modelOption.properties.inputFormat.supportsImage === true;

    // Weights identity: the declared file must be the file the serving process actually loads.
    let weightsSha256: string | null = null;
    let servedWeightsFile: string | null = null;
    if (project.model.weightsFile) {
      const weightsPath = resolveUserPath(project.model.weightsFile, projectDir);
      const served = await confirmServedWeights({
        baseUrl: opened.getProviderBaseUrl(selectionBase.providerId),
        weightsFile: weightsPath,
      });
      if (!served.ok) {
        throw new ResearchRefusal(
          `The weights of ${project.model.id} cannot be tied to the model it serves: ${served.reason}. Remove weightsFile to run without a weights identity.`,
        );
      }
      servedWeightsFile = served.servedFile;
      weightsSha256 = await sha256File(weightsPath).catch(() => {
        throw new ResearchRefusal(`The weights file ${weightsPath} could not be read.`);
      });
      if (project.model.weightsSha256 && project.model.weightsSha256 !== weightsSha256) {
        throw new ResearchRefusal(`The weights of ${project.model.id} have SHA-256 ${weightsSha256}, not the declared ${project.model.weightsSha256}.`);
      }
    }

    const identity: ResearchCodingIdentity = {
      projectSha256,
      corpusSha256,
      rubricSha256,
      labelsSha256: labelsResult?.sha256 ?? null,
      license: project.corpus.license,
      model: {
        id: project.model.id,
        weightsSha256,
        declaredWeightsSha256: project.model.weightsSha256 ?? null,
        servedWeightsFile,
      },
      images: project.images,
      temperature: project.temperature,
      outputContractSha256,
      cliVersion: version,
    };
    // What the model is asked: corpus, rubric, model and served weights, modality, temperature and
    // the output contract. Operational facts (CLI version, labels file, licence) never change a request.
    const codingIdentitySha256 = sha256Text(
      codingQuestion({
        corpusSha256,
        rubricSha256,
        modelId: identity.model.id,
        weightsSha256,
        servedWeightsFile,
        images: identity.images,
        temperature: identity.temperature,
        outputContractSha256,
      }),
    );

    // --rerun: the earlier report must be the same instrument run on the same inputs.
    const earlier = input.rerun ? await loadEarlierReport(resolve(workingDirectory, input.rerun), identity) : undefined;

    // The journal: finished model requests of this identity are reused; nothing else is.
    const journal = await readJournal(journalPath, codingIdentitySha256);
    const counters: RunCounters = {
      requestsSent: 0,
      resumed: 0,
      journalIgnored: journal.ignored,
      structuredOutput: "json-schema",
      model: identity.model.id,
    };

    emitLine(ctx, input.json, {
      protocol: RESEARCH_CODING_JSON_PROTOCOL,
      type: "coding-started",
      name: project.name,
      items: loaded.length,
      model: identity.model.id,
      codingIdentitySha256,
    });

    const items: ResearchCodingEntry[] = [];
    const stop = new AbortController();
    const onSignal = () => stop.abort();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    let stoppedBy: "signal" | "offline" | undefined;
    try {
      for (const loadedItem of loaded) {
        const base = {
          id: loadedItem.item.id,
          sourceSha256: loadedItem.sourceSha256,
          modality: loadedItem.modality,
          requestKey: sha256Text(`${codingIdentitySha256}${loadedItem.sourceSha256}${loadedItem.item.id}`),
        };
        const journaled = journal.entries.get(base.requestKey);
        if (journaled !== undefined && !(input.retryFailed && journaled.status === "failed")) {
          items.push(journaled);
          counters.resumed += 1;
          emitItem(ctx, input.json, journaled);
          continue;
        }
        let skipped: ResearchCodingEntry | undefined;
        if (stop.signal.aborted || stoppedBy) {
          skipped = failure("cancelled", stoppedBy ? `the run stopped (${stoppedBy})` : "the run was stopped", base);
        } else if (loadedItem.modality === "observation" && !loadedItem.item.observation) {
          skipped = failure("missing-observation", "the item has no labelled observation to code", base);
        } else if (loadedItem.modality === "image" && !supportsImage) {
          skipped = failure("unsupported-modality", `the model ${identity.model.id} does not accept image input`, base);
        }
        if (skipped) {
          items.push(skipped);
          emitItem(ctx, input.json, skipped);
          continue;
        }

        const timeoutSignal = AbortSignal.timeout(RESEARCH_CODING_ITEM_TIMEOUT_MS);
        const request = {
          opened,
          project,
          loadedItem,
          contractText: contract.contractText,
          jsonSchema: contract.jsonSchema,
          selection,
          abortSignal: AbortSignal.any([timeoutSignal, stop.signal]),
        };
        const startedAt = Date.now();
        let entry: ResearchCodingEntry;
        try {
          let reply = await requestCoding({ ...request, structuredOutput: counters.structuredOutput });
          if (reply.resend) {
            // The first attempt was refused before anything was sent (no structured output on this
            // model); one resend in text mode is the same single request, not a repeated paid one.
            counters.structuredOutput = reply.structuredOutput;
            reply = await requestCoding({ ...request, structuredOutput: counters.structuredOutput });
          }
          entry = codingEntryFromReply(reply, base, project.rubric.codes, Date.now() - startedAt, loadedItem);
        } catch (error) {
          const durationMs = Date.now() - startedAt;
          if (stop.signal.aborted && !timeoutSignal.aborted) {
            entry = { ...failure("cancelled", "the run was stopped", base), durationMs };
          } else if (timeoutSignal.aborted) {
            entry = {
              ...failure("timeout", `the request exceeded ${Math.round(RESEARCH_CODING_ITEM_TIMEOUT_MS / 1000)} s`, base),
              durationMs,
            };
          } else if (isOfflineRefusal(error)) {
            entry = { ...failure("offline", OFFLINE_ERROR_MESSAGE, base), durationMs };
            // The run stops at the first offline refusal; the rest of the corpus is not sent.
            stoppedBy = "offline";
          } else if (isImageInputUnsupported(error)) {
            entry = {
              ...failure("unsupported-modality", `the model ${identity.model.id} does not accept image input`, base),
              durationMs,
            };
          } else {
            entry = { ...failure("provider", errorMessage(error).slice(0, 2_000), base), durationMs };
          }
        }
        items.push(entry);
        counters.requestsSent += isRequestCounted(entry) ? 1 : 0;
        if (isJournaled(entry)) await appendJournal(journalPath, entry, codingIdentitySha256);
        emitItem(ctx, input.json, entry);
      }
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }

    const cancelled = stop.signal.aborted || stoppedBy === "offline";
    const summary = summarize(items);
    const labels = labelsResult
      ? compareCodingLabels({ labels: labelsResult.labels, items, codes: project.rubric.codes })
      : null;
    const body = {
      format: RESEARCH_CODING_REPORT_FORMAT,
      identity,
      outputContract: contract,
      summary,
      items,
      labels,
      cancelled,
      stoppedBy: stoppedBy ?? null,
      ...(earlier ? { rerun: { report: earlier.path, ...compareRerun(earlier.items, items) } } : {}),
    };
    const report = {
      ...body,
      // The process record: how this run got its items. Outside the hash so a reproduction from
      // the journal (zero requests, every item resumed) has the earlier report's reportSha256.
      run: counters,
      createdAt: new Date().toISOString(),
      reportSha256: sha256Text(canonicalJson(body)),
    };
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`);

    const failed = items.filter((entry) => entry.status === "failed").length;
    const exitCode = failed === 0 && !cancelled ? EXIT_CODED : EXIT_INCOMPLETE;
    emitLine(ctx, input.json, {
      protocol: RESEARCH_CODING_JSON_PROTOCOL,
      type: "coding-finished",
      report: outPath,
      reportSha256: report.reportSha256,
      exitCode,
      coded: items.length - failed,
      failed,
      requestsSent: counters.requestsSent,
    });
    if (!input.json) {
      ctx.stdout.write(
        `${project.name}: ${items.length - failed}/${items.length} coded, ${failed} failed, ${summary.uncertain} uncertain; ${counters.requestsSent} request(s), ${counters.resumed} resumed from the journal\n`,
      );
      ctx.stdout.write(`Report: ${outPath} (sha256 ${report.reportSha256})\n`);
      if (labels) {
        const compared = labels.codes.reduce((total, code) => total + code.compared, 0);
        const agreed = labels.codes.reduce((total, code) => total + code.agreed, 0);
        ctx.stdout.write(
          `Labels: ${agreed}/${compared} agreed (${labels.labels} label(s), ${labels.unknown.length} unknown); calibration high ${formatRate(labels.calibration.high.agreement)}, below ${formatRate(labels.calibration.below.agreement)}\n`,
        );
      }
    }
    return exitCode;
  } catch (error) {
    const message = error instanceof ResearchRefusal ? error.message : errorMessage(error);
    emitLine(ctx, input.json, {
      protocol: RESEARCH_CODING_JSON_PROTOCOL,
      type: "error",
      message,
      exitCode: EXIT_REFUSAL,
    });
    if (!input.json) ctx.stderr.write(`Error: ${message}\n`);
    return EXIT_REFUSAL;
  } finally {
    await opened?.close();
  }
}

export { EXIT_CODED, EXIT_INCOMPLETE, EXIT_REFUSAL, RESEARCH_CODING_USAGE, ResearchRefusal, parseResearchCodingArgs };
