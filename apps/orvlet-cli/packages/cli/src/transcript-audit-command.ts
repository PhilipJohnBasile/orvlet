// `orvlet transcript audit <file> [--json]` (specs/transcript-failure-audit.md): reviews one stored
// stream-json transcript for known agent failure modes. Reads one file; no model, network or writes.
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

import { TRANSCRIPT_AUDIT_RULES, auditTranscript } from "@orvlet/shared/transcript-failure-audit";

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

export const TRANSCRIPT_AUDIT_USAGE = `Usage: orvlet transcript audit <transcript.jsonl> [--json]
Review one stream-json transcript (orvlet exec --output-format stream-json) for known agent failure modes:
${Object.entries(TRANSCRIPT_AUDIT_RULES).map(([rule, entry]) => `  ${rule.padEnd(30)} ${entry.failureMode}`).join("\n")}
Fixed local rules; findings are review candidates, not a verdict. No model, network or writes. At most 64 MiB.
Exit 0: finished run, no candidates; 2: review candidates; 3: the run did not finish; 1: invalid invocation or file.
`;

export async function runTranscriptAuditCommand(context: {
  argv: readonly string[];
  cwd: string;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}): Promise<number> {
  const [action, ...rest] = context.argv;
  if (context.argv.length === 1 && (action === "--help" || action === "-h")) {
    context.stdout.write(TRANSCRIPT_AUDIT_USAGE);
    return 0;
  }
  const json = rest.includes("--json");
  const files = rest.filter((arg) => arg !== "--json");
  if (action !== "audit" || files.length !== 1 || files[0]!.startsWith("-") || rest.filter((arg) => arg === "--json").length > 1) {
    context.stderr.write(TRANSCRIPT_AUDIT_USAGE);
    return 1;
  }
  const path = resolve(context.cwd, files[0]!);
  let text: string;
  try {
    const info = await stat(path);
    if (!info.isFile()) throw Object.assign(new Error("not a file"), { code: "ENOTFILE" });
    if (info.size > MAX_TRANSCRIPT_BYTES) {
      context.stderr.write("The transcript is larger than 64 MiB.\n");
      return 1;
    }
    text = await readFile(path, "utf8");
  } catch {
    context.stderr.write(`Cannot read ${JSON.stringify(path)} as a transcript file.\n`);
    return 1;
  }
  const report = auditTranscript(text.split("\n"));
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  if (json) context.stdout.write(`${JSON.stringify({ file: path, sha256, ...report }, null, 2)}\n`);
  else {
    context.stdout.write(
      `${JSON.stringify(path)}: ${report.events} events, ${report.toolCalls} tool calls (${report.failedToolCalls} failed), ` +
        `${report.finished ? "finished" : "did not finish"}; ${report.findings.length} review candidates.\n`,
    );
    for (const finding of report.findings) {
      const where = finding.toolCallId ? ` ${finding.tool ?? "tool"} call ${JSON.stringify(finding.toolCallId)}` : " final response";
      context.stdout.write(`[${finding.rule}] ${finding.failureMode} (${where.trim()}): ${finding.explanation}${finding.detail ? ` ${JSON.stringify(finding.detail)}` : ""}\n`);
    }
  }
  return !report.finished ? 3 : report.findings.length > 0 ? 2 : 0;
}
