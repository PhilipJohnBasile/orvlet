// Row 3204: reads one local OTLP/JSON trace file the user chose and summarizes it. Electron-free.
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { summarizeOtlpTraces, type TraceSummaryResult } from "@orvlet/shared/trace-summary";

const MAX_TRACE_BYTES = 64 * 1024 * 1024;

export async function readTraceSummary(path: string): Promise<TraceSummaryResult> {
  const fileName = basename(path);
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) return { status: "failed", problem: `${fileName} could not be read.` };
  if (info.size > MAX_TRACE_BYTES) return { status: "failed", problem: `${fileName} is too large to summarize.` };
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { status: "failed", problem: `${fileName} could not be read.` };
  }
  const summary = summarizeOtlpTraces([{ label: fileName, text }]);
  return summary.spanCount === 0 && summary.problems.length > 0
    ? { status: "failed", problem: summary.problems[0]! }
    : { status: "ok", fileName, summary };
}
