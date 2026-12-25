import { scanInstructions } from "./scan.js";
import { INSTRUCTION_TRIM_USAGE } from "./trim-command.js";
export const INSTRUCTION_AUDIT_USAGE = `Usage: orvlet instructions audit [--cwd <directory>] [--json]
Review project AGENTS.md, CLAUDE.md, GEMINI.md and Markdown in .agents/.claude/.orvlet skills, agents and commands.
Read-only local heuristics with suggested edits; no model, network, fixes or quality guarantee.
Limits: 200 files, 256 KiB/file, 8 MiB total, 10,000 entries, depth 12, 1,000 findings.
Exit 0: no candidates; 2: review candidates; 3: incomplete coverage; 1: invalid invocation/root.
`;
export async function runInstructionAuditCommand(context: {
  argv: readonly string[]; cwd: string; stdin?: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream;
}): Promise<number> {
  if (context.argv.length === 1 && ["--help", "-h"].includes(context.argv[0]!)) {
    context.stdout.write(`${INSTRUCTION_AUDIT_USAGE}\n${INSTRUCTION_TRIM_USAGE}`); return 0;
  }
  if (context.argv[0] === "trim") {
    const { runInstructionTrimCommand } = await import("./trim-command.js");
    return runInstructionTrimCommand(context);
  }
  if (context.argv[0] !== "audit" || context.argv.slice(1).some((arg) => arg !== "--json") || context.argv.filter((arg) => arg === "--json").length > 1) {
    context.stderr.write(INSTRUCTION_AUDIT_USAGE); return 1;
  }
  try {
    const report = await scanInstructions(context.cwd);
    if (context.argv.includes("--json")) context.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else {
      context.stdout.write(`${report.scope}\nScanned ${report.files.length} files; ${report.findings.length} review candidates; coverage ${report.complete ? "complete within declared scope" : "incomplete"}.\n`);
      for (const finding of report.findings) context.stdout.write(`${JSON.stringify(finding.path)}:${finding.line}:${finding.column} [${finding.rule}] ${finding.explanation}\n  Suggested edit: ${finding.suggestion}\n`);
      for (const issue of report.issues) context.stdout.write(`${JSON.stringify(issue.path)}: ${issue.reason}\n`);
    }
    return !report.complete ? 3 : report.findings.length ? 2 : 0;
  } catch { context.stderr.write("Cannot audit the selected directory. Check that it exists and is readable.\n"); return 1; }
}
