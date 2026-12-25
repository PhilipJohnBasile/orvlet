// ============================================================
// security_finding — records findings, stores proposed patches, and exports/imports SARIF 2.1.0
// (specs/security-finding-validation.md). Writes the ledger (and SARIF) like Edit; never applies a
// patch, never uploads anything.
// ============================================================

import {
  SECURITY_FINDING_TOOL_NAME,
  SECURITY_LEDGER_MAX_BYTES,
  SECURITY_LEDGER_MAX_FINDINGS,
  SecurityFindingInputJsonSchema,
  SecurityFindingInputSchema,
  SecurityFindingOutputJsonSchema,
  SecurityFindingOutputSchema,
  type SecurityFindingInput,
  type SecurityFindingOutput,
  type SecurityFindingRecord,
  type SecurityFindingsLedger,
} from "@orvlet/contracts";
import { toolTrace } from "../multi-file-change.js";
import { commitGraph, traceThreat } from "../security-validation/graph-source.js";
import {
  fileAtCommit,
  readLedger,
  readThreatModel,
  resolveCommit,
  resolveSecurityFilePath,
  workspaceRelative,
  ledgerNotes,
  writeJsonFile,
  writeLedger,
  type LedgerRead,
} from "../security-validation/files.js";
import { patchPathProblem } from "../security-validation/isolated-run.js";
import { findingId, proposePatchRefusal, sha256, summarize } from "../security-validation/ledger.js";
import { exportSarif, importSarif } from "../security-validation/sarif.js";
import type { ToolEntry, ToolExecutionContext, ToolHandler, ToolHandlerFailure } from "../types.js";

const DESCRIPTION = [
  "Manages the security findings ledger (.orvlet/security-findings.json). action record: bind a suspected finding",
  "(threat_id, file, line, title, message, origin model/scanner/history; never user) to a commit (revision, default HEAD)",
  "and trace its reachability; it starts as an unvalidated candidate. propose_patch: store a unified diff for a",
  "reproduced finding (never applied to the workspace). export_sarif / import_sarif: exchange findings as SARIF",
  "2.1.0 bound to Git revisions; imported findings are candidates. Writes workspace files and asks like Edit.",
].join(" ");

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

function now(): string {
  return new Date().toISOString();
}

function workspaceIdentity(context: ToolExecutionContext): string {
  return context.workspaceIdentity?.trim() || context.workspaceRoot;
}

async function save(context: ToolExecutionContext, target: Extract<LedgerRead, { ok: true }>, ledger: SecurityFindingsLedger): Promise<ToolHandlerFailure | undefined> {
  if (ledger.findings.length > SECURITY_LEDGER_MAX_FINDINGS) return failure(`The ledger would hold more than ${SECURITY_LEDGER_MAX_FINDINGS} findings.`);
  if (JSON.stringify(ledger).length > SECURITY_LEDGER_MAX_BYTES) return failure("The ledger would be larger than 8 MiB.");
  const refused = await writeLedger(context, target, ledger);
  return refused ? failure(refused) : undefined;
}

async function record(context: ToolExecutionContext, input: SecurityFindingInput): Promise<SecurityFindingOutput | ToolHandlerFailure> {
  if (!input.threat_id || !input.file || input.line === undefined || !input.title || !input.message) {
    const missing = (["threat_id", "file", "line", "title", "message"] as const).filter((field) => input[field] === undefined || input[field] === "");
    return failure(`record needs threat_id, file, line, title and message; missing: ${missing.join(", ")}.`);
  }
  const model = await readThreatModel(context, input.threat_model);
  if ("error" in model) return failure(model.error);
  if (!model.ok) return failure(`The threat model is not valid: ${model.problems.join(" ")}`);
  const threat = model.model.threats.find((candidate) => candidate.id === input.threat_id);
  if (!threat) {
    return failure(`The threat model ${model.path.shown} has no threat ${input.threat_id}; its threats are ${model.model.threats.map((candidate) => candidate.id).join(", ")}.`);
  }
  const file = await workspaceRelative(context, input.file);
  if (!file) return failure(`${input.file} is not inside the workspace.`);
  const commit = await resolveCommit(context, SECURITY_FINDING_TOOL_NAME, input.revision ?? "HEAD");
  if ("error" in commit) return failure(commit.error);
  let introducedIn: string | undefined;
  if (input.introduced_in) {
    const introduced = await resolveCommit(context, SECURITY_FINDING_TOOL_NAME, input.introduced_in);
    if ("error" in introduced) return failure(introduced.error);
    introducedIn = introduced.commit;
  }
  const content = await fileAtCommit(context, SECURITY_FINDING_TOOL_NAME, commit.commit, file);
  if ("error" in content) return failure(content.error);
  if (input.line > content.content.split(/\r?\n/u).length) return failure(`${file} has no line ${input.line} at ${commit.commit.slice(0, 12)}.`);
  const ledger = await readLedger(context, input.ledger, "write");
  if (!ledger.ok) return failure(ledger.error);
  // The model cannot say the user reported a finding (the input schema has no "user" either).
  if ((input.origin as string | undefined) === "user") return failure('origin "user" cannot be set by a tool call; record it as "model" and ask the user to confirm it with security_review.');
  const origin = input.origin ?? "model";
  const id = findingId({ threatId: threat.id, file, line: input.line, revision: commit.commit, origin });
  if (ledger.ledger.findings.some((finding) => finding.id === id)) return failure(`${id} is already recorded.`);
  const graph = await commitGraph(context, SECURITY_FINDING_TOOL_NAME, commit.commit);
  const reachability = "error" in graph
    ? { status: "unknown" as const, path: [], reason: graph.error }
    : traceThreat(graph.graph, model.model, threat, { file, line: input.line }).reachability;
  const at = now();
  const finding: SecurityFindingRecord = {
    id,
    threatId: threat.id,
    title: input.title,
    message: input.message,
    file,
    line: input.line,
    revision: commit.commit,
    blob: content.blob,
    ...(introducedIn ? { introducedIn } : {}),
    origin,
    ...(input.rule ? { rule: input.rule } : {}),
    ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
    state: "candidate",
    reachability,
    validations: [],
    reviews: [],
    createdAt: at,
    updatedAt: at,
  };
  const next = { version: 1 as const, findings: [...ledger.ledger.findings, finding] };
  const saved = await save(context, ledger, next);
  if (saved) return saved;
  return {
    action: "record",
    ledger: ledger.path.shown,
    findings: [summarize(finding)],
    reachability,
    notes: ["Recorded as an unvalidated candidate. Reproduce it with security_validate mode reproduce before treating it as real.", ...ledgerNotes(ledger)],
  };
}

async function proposePatch(context: ToolExecutionContext, input: SecurityFindingInput): Promise<SecurityFindingOutput | ToolHandlerFailure> {
  if (!input.finding_id || !input.patch) return failure("propose_patch needs finding_id and patch.");
  const problem = patchPathProblem(input.patch);
  if (problem) return failure(problem);
  const ledger = await readLedger(context, input.ledger, "write");
  if (!ledger.ok) return failure(ledger.error);
  const index = ledger.ledger.findings.findIndex((finding) => finding.id === input.finding_id);
  if (index < 0) return failure(`No finding ${input.finding_id} in ${ledger.path.shown}.`);
  const finding = ledger.ledger.findings[index]!;
  const refusal = proposePatchRefusal(finding);
  if (refusal) return failure(refusal);
  const at = now();
  const updated: SecurityFindingRecord = {
    ...finding,
    state: "patch_proposed",
    patch: { sha256: sha256(input.patch), content: input.patch, proposedAt: at },
    updatedAt: at,
  };
  const findings = [...ledger.ledger.findings];
  findings[index] = updated;
  const saved = await save(context, ledger, { version: 1, findings });
  if (saved) return saved;
  return {
    action: "propose_patch",
    ledger: ledger.path.shown,
    findings: [summarize(updated)],
    notes: [`Stored patch ${updated.patch!.sha256.slice(0, 12)}; it was not applied. Retest it with security_validate mode patch.`, ...ledgerNotes(ledger)],
  };
}

function stateCounts(findings: readonly SecurityFindingRecord[]): string {
  const counts = new Map<string, number>();
  for (const finding of findings) counts.set(finding.state, (counts.get(finding.state) ?? 0) + 1);
  return [...counts.entries()].map(([state, count]) => `${state} ${count}`).join(", ") || "none";
}

async function exportFindings(context: ToolExecutionContext, input: SecurityFindingInput): Promise<SecurityFindingOutput | ToolHandlerFailure> {
  if (!input.sarif?.trim()) return failure("export_sarif needs sarif: the output path.");
  const target = await resolveSecurityFilePath(context, input.sarif, "", "write");
  if ("error" in target) return failure(target.error);
  if (!/\.(sarif|json)$/iu.test(target.shown)) return failure("The SARIF file name must end in .sarif or .json.");
  const ledger = await readLedger(context, input.ledger, "read");
  if (!ledger.ok) return failure(ledger.error);
  const wanted = input.finding_ids ? new Set(input.finding_ids) : undefined;
  const findings = ledger.ledger.findings.filter((finding) => !wanted || wanted.has(finding.id));
  if (wanted && findings.length !== wanted.size) return failure("Some finding_ids are not in the ledger.");
  const model = await readThreatModel(context, input.threat_model);
  const sarif = exportSarif(findings, "error" in model || !model.ok ? undefined : model.model, workspaceIdentity(context));
  const refused = await writeJsonFile(context, target, sarif);
  if (refused) return failure(refused);
  return {
    action: "export_sarif",
    ledger: ledger.path.shown,
    sarif: target.shown,
    exported: findings.length,
    findings: findings.map(summarize),
    notes: [
      `States: ${stateCounts(findings)}.`,
      "SARIF 2.1.0 with one run per revision; output tails and patch text are not exported (only the patch hash).",
      ...ledgerNotes(ledger),
    ],
  };
}

async function importFindings(context: ToolExecutionContext, input: SecurityFindingInput): Promise<SecurityFindingOutput | ToolHandlerFailure> {
  if (!input.sarif?.trim()) return failure("import_sarif needs sarif: the input path.");
  const source = await resolveSecurityFilePath(context, input.sarif, "", "read");
  if ("error" in source) return failure(source.error);
  let json: unknown;
  try {
    const read = await context.fileSystemPort!.readTextFile(
      { path: source.absolute, maxBytes: SECURITY_LEDGER_MAX_BYTES, trace: toolTrace(context) },
      { signal: context.abortSignal },
    );
    if (read.truncated) return failure(`${source.shown} is larger than 8 MiB.`);
    json = JSON.parse(read.content);
  } catch (error) {
    return failure(`${source.shown} could not be read as JSON (${error instanceof Error ? error.message : String(error)}).`);
  }
  const model = await readThreatModel(context, input.threat_model);
  if ("error" in model) return failure(model.error);
  if (!model.ok) return failure(`The threat model is not valid: ${model.problems.join(" ")}`);
  const imported = importSarif(json, new Set(model.model.threats.map((threat) => threat.id)), now());
  if ("error" in imported) return failure(imported.error);
  const ledger = await readLedger(context, input.ledger, "write");
  if (!ledger.ok) return failure(ledger.error);
  const known = new Set(ledger.ledger.findings.map((finding) => finding.id));
  const added: SecurityFindingRecord[] = [];
  const problems = [...imported.problems];
  let skipped = 0;
  for (const finding of imported.findings) {
    if (known.has(finding.id)) {
      skipped += 1;
      continue;
    }
    // The location must exist at the claimed revision; the blob is read from Git, not trusted.
    const content = await fileAtCommit(context, SECURITY_FINDING_TOOL_NAME, finding.revision, finding.file);
    if ("error" in content) {
      problems.push(`${finding.id}: ${content.error}`);
      continue;
    }
    if (finding.blob !== "0".repeat(40) && finding.blob !== content.blob) problems.push(`${finding.id}: the file's blob differs from the SARIF claim; the repository's blob was kept.`);
    known.add(finding.id);
    added.push({ ...finding, blob: content.blob });
  }
  const saved = await save(context, ledger, { version: 1, findings: [...ledger.ledger.findings, ...added] });
  if (saved) return saved;
  return {
    action: "import_sarif",
    ledger: ledger.path.shown,
    sarif: source.shown,
    imported: added.length,
    skipped,
    findings: added.map(summarize),
    notes: [...problems, "Imported findings are candidates: a state claimed in the SARIF file is kept as importedState, never as evidence.", ...ledgerNotes(ledger)],
  };
}

const securityFindingHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityFindingInputSchema.parse(input);
  if (!context.fileSystemPort) return failure("security_finding needs file access in this session.");
  switch (parsed.action) {
    case "record":
      return record(context, parsed);
    case "propose_patch":
      return proposePatch(context, parsed);
    case "export_sarif":
      return exportFindings(context, parsed);
    case "import_sarif":
      return importFindings(context, parsed);
  }
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityFindingOutputSchema.safeParse(output);
  if (!parsed.success) return "security_finding produced no readable result.";
  const data = parsed.data;
  const lines: string[] = [];
  switch (data.action) {
    case "record":
      lines.push(`Recorded in ${data.ledger}:`);
      break;
    case "propose_patch":
      lines.push(`Patch stored in ${data.ledger}:`);
      break;
    case "export_sarif":
      lines.push(`Exported ${data.exported ?? 0} finding(s) from ${data.ledger} to ${data.sarif}.`);
      break;
    case "import_sarif":
      lines.push(`Imported ${data.imported ?? 0} finding(s) from ${data.sarif} into ${data.ledger}; ${data.skipped ?? 0} already present.`);
      break;
  }
  for (const finding of data.findings) {
    lines.push(`${finding.id} [${finding.state}] ${finding.threatId} ${finding.file}:${finding.line} @${finding.revision.slice(0, 12)} (${finding.origin}) — ${finding.title}`);
  }
  if (data.reachability) {
    lines.push(`Reachability: ${data.reachability.status}${data.reachability.path.length ? ` via ${data.reachability.path.map((step) => step.symbol).join(" -> ")}` : ""}`);
    if (data.reachability.reason) lines.push(`    ${data.reachability.reason}`);
  }
  lines.push(...data.notes);
  return lines.join("\n");
}

export const securityFindingToolEntry: ToolEntry = {
  capability: "Record security findings, store proposed patches and exchange SARIF",
  metadata: {
    name: SECURITY_FINDING_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 120_000,
    maxOutputBytes: 50_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
    allowedInPlanMode: false,
  },
  handler: securityFindingHandler,
  formatModelContent,
  inputSchema: SecurityFindingInputJsonSchema,
  outputSchema: SecurityFindingOutputJsonSchema,
  runtimeInputSchema: SecurityFindingInputSchema,
  runtimeOutputSchema: SecurityFindingOutputSchema,
  permission: {
    permission: "edit",
    reason: "security_finding writes the findings ledger (and SARIF files) in the workspace",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 50_000, maxModelBytes: 50_000, strategy: "truncate", preview: { maxBytes: 50_000, direction: "head" } },
  timeout: { defaultMs: 120_000, maxMs: 120_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_finding was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
