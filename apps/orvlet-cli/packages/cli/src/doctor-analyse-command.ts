// `orvlet doctor --analyse` (specs/doctor-repairs.md, "CLI"): run this process's doctor checks, ask
// the selected model once which entries of the closed repair catalog fit, and print the offered and
// refused proposals. Analysis only: nothing is changed, nothing the model writes is executed, and
// with no eligible entry no model is asked. Apply and Undo stay in the desktop Doctor dialog.
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import {
  buildDoctorRepairPrompt,
  eligibleDoctorRepairs,
  parseDoctorRepairReply,
  type DoctorRepairAnalysis,
  type DoctorRepairFacts,
} from "@orvlet/shared/doctor-repairs";
import { formatDoctorReport } from "@orvlet/shared/session-diagnostics";
import type { RunDependencies } from "./cli-types.js";
import { openHeadlessApp, type OpenedHeadlessApp } from "./headless-app.js";

const ANALYSIS_TIMEOUT_MS = 120_000;

export interface DoctorAnalyseInput {
  workingDirectory: string;
  /** `--model <provider>/<model>`; otherwise the session's selected model. */
  model?: string;
}

export function formatDoctorRepairAnalysis(analysis: DoctorRepairAnalysis): string {
  const lines: string[] = [];
  if (analysis.eligible === 0) {
    lines.push("Analysis: no repair in the catalog applies to this setup, so no model was asked.");
    return `${lines.join("\n")}\n`;
  }
  const model = analysis.model ? `${analysis.model.providerId}/${analysis.model.modelId}` : "the selected model";
  lines.push(`Analysis by ${model} (${analysis.eligible} repair${analysis.eligible === 1 ? "" : "s"} could apply):`);
  if (analysis.proposals.length === 0) lines.push("  The model proposed no repair.");
  analysis.proposals.forEach((proposal, index) => {
    lines.push(`  ${index + 1}. ${proposal.title} [${proposal.repair} ${proposal.target}]`);
    lines.push(`     Changes: ${proposal.change}`);
    lines.push(`     Model's reason: ${proposal.reason}`);
  });
  for (const refusal of analysis.refused) {
    lines.push(`  Refused: ${refusal.repair}${refusal.target ? ` (${refusal.target})` : ""}: ${refusal.why}`);
  }
  lines.push("Nothing was changed. Apply a proposal from /doctor in the desktop app, whose Doctor dialog keeps Undo.");
  return `${lines.join("\n")}\n`;
}

export async function runDoctorAnalyseCommand(
  ctx: RunContext,
  input: DoctorAnalyseInput,
  options: GlobalOptions,
  deps: RunDependencies,
  version: string,
): Promise<number> {
  const json = options.json || options.outputFormat === "json";
  let opened: OpenedHeadlessApp | undefined;
  try {
    opened = await openHeadlessApp({
      deps,
      options,
      version,
      workingDirectory: input.workingDirectory,
      ...(input.model ? { model: input.model } : {}),
    });
    const report = await opened.app.runDoctorChecks();
    const facts: DoctorRepairFacts = opened.readDoctorRepairFacts();
    const candidates = eligibleDoctorRepairs(facts);
    let analysis: DoctorRepairAnalysis;
    if (candidates.length === 0) {
      analysis = { proposals: [], refused: [], eligible: 0 };
    } else {
      const current = opened.app.getCurrentModelOption?.()?.ref;
      // The registry completes the selection's options (its default reasoning level).
      const selection = current ? (opened.app.completeModelSelection?.(current) ?? current) : undefined;
      if (!selection) throw new Error("No model is available to analyse the report. Set up a model first, or pass --model.");
      const result = await opened.app.generateWorkspaceText(
        {
          selection,
          prompt: buildDoctorRepairPrompt(report, candidates),
          querySource: "doctor_repair_analysis",
          maxOutputTokens: 800,
        },
        { abortSignal: AbortSignal.timeout(ANALYSIS_TIMEOUT_MS) },
      );
      const parsed = parseDoctorRepairReply(result.text, candidates);
      analysis = {
        ...parsed,
        model: { providerId: result.selection.providerId, modelId: result.selection.modelId },
        eligible: candidates.length,
      };
    }
    if (json) ctx.stdout.write(`${JSON.stringify({ report, analysis }, null, 2)}\n`);
    else ctx.stdout.write(`${formatDoctorReport(report)}\n\n${formatDoctorRepairAnalysis(analysis)}`);
    return 0;
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    const message = timedOut
      ? "The model did not answer within 2 minutes; nothing was changed."
      : error instanceof Error
        ? error.message
        : String(error);
    ctx.stderr.write(`Error: ${message}\n`);
    if (options.verbose && error instanceof Error && error.stack) ctx.stderr.write(`${error.stack}\n`);
    return 1;
  } finally {
    await opened?.close();
  }
}
