// `orvlet trace summary <file>...` (row 3204): reads local OTLP/JSON trace files (the ones the task's
// Export… dialog saves, specs/task-run-trace-export.md) and prints per-span counts, durations and
// failures. Local files only; no runtime, storage or network.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { formatTraceSummary, summarizeOtlpTraces } from "@orvlet/shared/trace-summary";

const USAGE = `Usage: orvlet trace summary <trace.json>... [--json]

Reads OTLP/JSON trace files saved from a task's Export… dialog and prints, for each span name, how
many there were, how many failed and how long they took, then the slowest spans. Nothing is sent
anywhere and nothing is written.
`;

export interface TraceCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export async function runTraceCommand(context: TraceCommandContext): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({ args: [...context.argv], allowPositionals: true, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  const [action, ...files] = parsed.positionals as string[];
  if (parsed.values.help) {
    context.stdout.write(USAGE);
    return 0;
  }
  if (action !== "summary" || files.length === 0) {
    context.stderr.write(USAGE);
    return 1;
  }
  const inputs: Array<{ label: string; text: string }> = [];
  const unreadable: string[] = [];
  for (const file of files) {
    try {
      inputs.push({ label: file, text: await readFile(file, "utf8") });
    } catch {
      unreadable.push(`${file}: could not be read.`);
    }
  }
  const summary = summarizeOtlpTraces(inputs);
  summary.problems.unshift(...unreadable);
  context.stdout.write(parsed.values.json ? `${JSON.stringify(summary, null, 2)}\n` : formatTraceSummary(summary));
  return summary.problems.length > 0 || summary.spanCount === 0 ? 1 : 0;
}
