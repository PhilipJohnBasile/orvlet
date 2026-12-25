// Hardening portfolio (specs/security-workflows.md, "security_hardening"): groups findings by class,
// lists structural options with their tradeoffs and records the user's pick. Never edits code.

import {
  SECURITY_HARDENING_CHOICES_PATH,
  SecurityHardeningChoicesSchema,
  type SecurityHardeningChoices,
  type SecurityHardeningGroup,
  type SecurityHardeningInput,
} from "@orvlet/contracts";
import { readLedger } from "../security-validation/files.js";
import { collectSecurityFindings } from "../handlers/security-scan.js";
import type { ToolExecutionContext, ToolHandlerFailure } from "../types.js";
import { readWorkspaceText } from "./common.js";
import { classOfRule, HARDENING_CLASSES, optionsOf } from "./hardening-catalog.js";

interface SourceFinding {
  file: string;
  line?: number;
  rule: string;
}

export type ChoicesFile = SecurityHardeningChoices;

/** Findings from the input, else the ledger, else a fresh scan. */
export async function hardeningSourceFindings(
  context: ToolExecutionContext,
  input: SecurityHardeningInput,
): Promise<{ findings: SourceFinding[]; origin: string; notes: string[] } | ToolHandlerFailure> {
  if (input.findings && input.findings.length > 0) {
    return { findings: input.findings.map((finding) => ({ file: finding.file, rule: finding.rule, ...(finding.line ? { line: finding.line } : {}) })), origin: "the supplied findings", notes: [] };
  }
  const ledger = await readLedger(context, input.ledger, "read");
  if (ledger.ok && ledger.ledger.findings.length > 0) {
    return {
      findings: ledger.ledger.findings.filter((finding) => finding.state !== "dismissed").map((finding) => ({ file: finding.file, line: finding.line, rule: finding.rule ?? finding.threatId })),
      origin: `the findings ledger ${ledger.path.shown}`,
      notes: [],
    };
  }
  const collected = await collectSecurityFindings(context, { ...(input.scan_path === undefined ? {} : { path: input.scan_path }), scope: "workspace" });
  if ("result" in collected) return collected;
  return {
    findings: collected.findings.map((finding) => ({ file: finding.file, line: finding.line, rule: finding.rule })),
    origin: "a fresh security_scan",
    notes: collected.notes,
  };
}

export function buildGroups(findings: readonly SourceFinding[]): SecurityHardeningGroup[] {
  const groups = new Map<string, SecurityHardeningGroup>();
  for (const finding of findings) {
    const entry = classOfRule(finding.rule);
    let group = groups.get(entry.id);
    if (!group) {
      group = { id: entry.id, title: entry.title, findings: [], options: optionsOf(entry) };
      groups.set(entry.id, group);
    }
    if (group.findings.length < 50) group.findings.push({ file: finding.file, ...(finding.line ? { line: finding.line } : {}), rule: finding.rule });
  }
  const order = [...HARDENING_CLASSES.map((entry) => entry.id), "other"];
  return [...groups.values()].sort((left, right) => order.indexOf(left.id) - order.indexOf(right.id));
}

export async function readChoices(context: ToolExecutionContext): Promise<ChoicesFile> {
  const read = await readWorkspaceText(context, SECURITY_HARDENING_CHOICES_PATH, 256 * 1024);
  if (read.status !== "ok") return { version: 1, choices: [] };
  try {
    const parsed = SecurityHardeningChoicesSchema.safeParse(JSON.parse(read.text));
    return parsed.success ? parsed.data : { version: 1, choices: [] };
  } catch {
    return { version: 1, choices: [] };
  }
}

const rating = (value: { level: string; note: string }) => `${value.level} - ${value.note}`;

export function portfolioMarkdown(groups: readonly SecurityHardeningGroup[], chosen: ChoicesFile, origin: string): string {
  const lines = [
    "# Security hardening portfolio",
    "",
    `Built from ${origin}. **No code was changed.** Pick one option per group with \`security_hardening\` action \`choose\`; code changes start only after a pick.`,
    "",
  ];
  for (const group of groups) {
    lines.push(`## ${group.title} (\`${group.id}\`)`, "", `Affects ${group.findings.length} finding(s): ${group.findings.slice(0, 10).map((finding) => `\`${finding.file}${finding.line ? `:${finding.line}` : ""}\``).join(", ")}${group.findings.length > 10 ? ", ..." : ""}.`, "");
    lines.push("| Option | Residual risk | Performance | Compatibility | Migration cost |", "| --- | --- | --- | --- | --- |");
    for (const option of group.options) {
      lines.push(`| **${option.title}** (\`${option.id}\`)${option.recommended ? " - recommended" : ""} | ${rating(option.residualRisk)} | ${rating(option.performance)} | ${rating(option.compatibility)} | ${rating(option.migrationCost)} |`);
    }
    lines.push("");
    for (const option of group.options) lines.push(`- \`${option.id}\`: ${option.summary}`);
    const pick = chosen.choices.find((choice) => choice.group === group.id);
    lines.push("", pick ? `Chosen by the user: \`${pick.option}\` (${pick.at}).` : "No option chosen; no code was changed.", "");
  }
  lines.push("---", "Ratings are general engineering judgement for each structural option, not measurements of this code.", "");
  return lines.join("\n");
}
