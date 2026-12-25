// `orvlet harness` (specs/predictive-router-and-harness-rows1594-1596.md, "Product surface"): run a
// harness evolution against a local model, review the winner's diff, record a decision that
// promotes it (or not), see which harness agent runtimes use, and roll a promotion back. Local
// files under the Orvlet data folder, plus only the local model endpoint the user names for
// `evolve`. Nothing is decided without the user's explicit --decision and --reviewer.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  decideHarnessReview,
  HarnessEvolutionRefusal,
  rollbackHarnessApply,
  runLiveHarnessEvolution,
  showHarnessReview,
} from "@orvlet/shared/harness-evolution-product-node";
import {
  defaultHarnessEvolutionDir,
  listHarnessEvolutionReceipts,
  harnessEvolutionReceiptFileName,
  loadActiveHarness,
} from "@orvlet/shared/harness-evolution-store-node";

const USAGE = `Usage:
  orvlet harness list [--dir <folder>] [--json]
  orvlet harness evolve --endpoint <http://127.0.0.1:port> [--model <id>] [--suite v1|v2]
      [--rounds <n>] [--seed <s>] [--delivery prompt-prefix|system] [--dir <folder>] [--json]
  orvlet harness review <run-receipt.json> [--json]
  orvlet harness decide <run-receipt.json> --decision approve|reject --diff-sha256 <hex>
      --reviewer "<who>" [--note "..."] [--dir <folder>] [--json]
  orvlet harness active [--dir <folder>] [--json]
  orvlet harness rollback <apply-receipt.json> [--dir <folder>] [--json]

evolve runs Practice/validation/held-out Exam evolution against a local Ollama-compatible endpoint
and saves a run receipt; it refuses to run when the endpoint does not answer. review shows the
winner's cumulative diff and its SHA-256, writing nothing. decide records your decision for that
exact diff; only an approval that passes the promotion gate writes the promoted harness, which
Orvlet's agent runtimes add to the context of new tasks (and of open tasks after /reload). rollback restores the previous text
byte-identically and stops runtimes from using the promoted harness.
The folder defaults to ~/.orvlet/harness-evolution (ORVLET_DATA_BASE_DIR overrides the home part).
`;

export interface HarnessCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export async function runHarnessCommand(context: HarnessCommandContext): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...context.argv],
      allowPositionals: true,
      options: {
        dir: { type: "string" },
        json: { type: "boolean", default: false },
        endpoint: { type: "string" },
        model: { type: "string" },
        suite: { type: "string", default: "v1" },
        rounds: { type: "string", default: "3" },
        seed: { type: "string", default: "1596" },
        delivery: { type: "string", default: "prompt-prefix" },
        decision: { type: "string" },
        "diff-sha256": { type: "string" },
        reviewer: { type: "string" },
        note: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;
  const [sub, target, ...extra] = positionals;
  if (values.help || !sub) {
    (values.help ? context.stdout : context.stderr).write(USAGE);
    return values.help ? 0 : 1;
  }
  const dir = values.dir ? resolve(context.cwd, values.dir) : defaultHarnessEvolutionDir(context.env);
  const print = (value: unknown, text: string) => context.stdout.write(values.json ? `${JSON.stringify(value, null, 2)}\n` : text);
  const needsTarget = sub === "review" || sub === "decide" || sub === "rollback";
  if (extra.length > 0 || (needsTarget && !target) || (!needsTarget && target)) {
    context.stderr.write(USAGE);
    return 1;
  }
  const targetPath = target ? resolve(context.cwd, target) : "";
  try {
    if (sub === "list") {
      const receipts = await listHarnessEvolutionReceipts(dir);
      const rows = receipts.map((receipt) => ({
        runId: receipt.runId,
        file: resolve(dir, harnessEvolutionReceiptFileName(receipt.runId)),
        outcomeSource: receipt.outcomeSource,
        modelId: receipt.modelId,
        winnerId: receipt.winnerId,
        exam: receipt.exam ? { winner: receipt.exam.winner.success, incumbent: receipt.exam.incumbent.success } : null,
      }));
      print(
        rows,
        rows.length === 0
          ? `No verified harness evolution runs in ${dir}.\n`
          : `${rows.map((row) => `${row.runId}  ${row.outcomeSource}  ${row.modelId}  winner ${row.winnerId ?? "none"}${row.exam ? `  exam ${row.exam.winner} vs ${row.exam.incumbent}` : ""}\n  ${row.file}`).join("\n")}\n`,
      );
      return 0;
    }
    if (sub === "evolve") {
      if (!values.endpoint) throw new HarnessEvolutionRefusal("--endpoint is required: name the local model endpoint to evolve against.");
      if (values.delivery !== "system" && values.delivery !== "prompt-prefix") throw new HarnessEvolutionRefusal("--delivery must be system or prompt-prefix.");
      const result = await runLiveHarnessEvolution({
        endpoint: values.endpoint,
        ...(values.model ? { model: values.model } : {}),
        seed: values.seed ?? "1596",
        rounds: Number(values.rounds) || 3,
        suite: values.suite ?? "v1",
        delivery: values.delivery,
        runtimeDir: dir,
      });
      const summary = {
        runId: result.runId,
        modelId: result.modelId,
        receiptPath: result.receiptPath,
        winnerId: result.receipt.winnerId,
        validationRejected: result.receipt.validationRejected,
        promotion: result.run.result.promotion ?? null,
      };
      print(summary, `Run ${result.runId} on ${result.modelId}: winner ${summary.winnerId ?? "none"}. Receipt: ${result.receiptPath}\nReview it with: orvlet harness review ${result.receiptPath}\n`);
      return 0;
    }
    if (sub === "review") {
      const view = await showHarnessReview(targetPath);
      print(
        { runId: view.receipt.runId, diff: view.diff ?? null, diffSha256: view.diffSha256 ?? null, lines: view.lines },
        `${view.lines.join("\n")}\n${view.diffSha256 ? `Decide with: orvlet harness decide ${targetPath} --decision approve|reject --diff-sha256 ${view.diffSha256} --reviewer "<who>"\n` : ""}`,
      );
      return 0;
    }
    if (sub === "decide") {
      if (values.decision !== "approve" && values.decision !== "reject") throw new HarnessEvolutionRefusal("--decision must be approve or reject.");
      if (!values["diff-sha256"] || !values.reviewer?.trim()) throw new HarnessEvolutionRefusal("--diff-sha256 (from review) and --reviewer are required to decide.");
      const result = await decideHarnessReview({
        receiptPath: targetPath,
        decision: values.decision,
        diffSha256: values["diff-sha256"],
        reviewer: values.reviewer,
        ...(values.note ? { note: values.note } : {}),
        runtimeDir: dir,
      });
      print(
        result,
        `${result.decision} recorded by ${result.reviewer}: gate ${result.verdict.decision}${result.verdict.reasons.length ? ` (${result.verdict.reasons.join("; ")})` : ""}.\n${result.applied ? `Promoted harness written to ${result.applied.artifactPath}; new tasks use it (open tasks after /reload). Roll back with: orvlet harness rollback ${result.applied.applyReceiptPath}\n` : "Nothing was promoted.\n"}`,
      );
      return result.decision === "approve" && !result.applied ? 2 : 0;
    }
    if (sub === "active") {
      const active = await loadActiveHarness(dir);
      print(
        active ? { ...active.pointer, textBytes: Buffer.byteLength(active.text, "utf8") } : null,
        active
          ? `Active harness: ${active.pointer.candidateId} from run ${active.pointer.runId}, promoted ${active.pointer.promotedAt}.\n${active.pointer.artifactPath}\n`
          : `No promoted harness is active in ${dir}.\n`,
      );
      return 0;
    }
    if (sub === "rollback") {
      const result = await rollbackHarnessApply({ applyReceiptPath: targetPath, runtimeDir: dir });
      print(result, `Rolled back ${result.rolledBack}; ${result.artifactPath} ${result.byteIdentical ? "matches" : "does NOT match"} the prior text.${result.activeCleared ? " Agent runtimes no longer use it." : ""}\n`);
      return result.byteIdentical ? 0 : 1;
    }
    context.stderr.write(`Unknown harness command "${sub}".\n${USAGE}`);
    return 1;
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
