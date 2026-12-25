// ============================================================
// security_hardening — a hardening portfolio with tradeoffs, and the user's pick
// (specs/security-workflows.md). Never changes source code. choose always asks the user.
// ============================================================

import {
  SECURITY_HARDENING_CHOICES_PATH,
  SECURITY_HARDENING_PORTFOLIO_PATH,
  SECURITY_HARDENING_TOOL_NAME,
  SecurityHardeningInputJsonSchema,
  SecurityHardeningInputSchema,
  SecurityHardeningOutputJsonSchema,
  SecurityHardeningOutputSchema,
  type SecurityHardeningOutput,
} from "@orvlet/contracts";
import { failure, writeWorkspaceText } from "../security-workflow/common.js";
import { buildGroups, hardeningSourceFindings, portfolioMarkdown, readChoices } from "../security-workflow/hardening.js";
import type { ToolEntry, ToolHandler, ToolRuntimePermissionCapability } from "../types.js";

const DESCRIPTION = [
  "Writes a security hardening portfolio from a scan, the findings ledger or supplied findings: for each class of finding it",
  "compares structural options by residual risk, performance, compatibility and migration cost. It never changes source",
  "code. action propose returns the portfolio (write true also saves .orvlet/security-hardening.md); action choose records",
  "the user's pick of one option for one group and always asks the user. Change code only for an option the user picked.",
].join(" ");

const securityHardeningHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityHardeningInputSchema.parse(input);
  if (!context.fileSystemPort) return failure("security_hardening needs file access in this session.");
  const source = await hardeningSourceFindings(context, parsed);
  if ("result" in source) return source;
  if (source.findings.length === 0) return failure("There are no findings to harden against. Run security_scan or record findings first.");
  const groups = buildGroups(source.findings);
  const choices = await readChoices(context);
  const notes = [...source.notes];
  if (parsed.action === "choose") {
    if (!parsed.group || !parsed.option) return failure("choose needs group and option from the portfolio.");
    const group = groups.find((entry) => entry.id === parsed.group);
    if (!group) return failure(`No group ${parsed.group}; the groups are ${groups.map((entry) => entry.id).join(", ")}.`);
    if (!group.options.some((option) => option.id === parsed.option)) {
      return failure(`No option ${parsed.option} in ${group.id}; the options are ${group.options.map((option) => option.id).join(", ")}.`);
    }
    const next = {
      version: 1 as const,
      choices: [
        ...choices.choices.filter((choice) => choice.group !== group.id),
        { group: group.id, option: parsed.option, at: new Date().toISOString(), toolCallId: context.toolCallId },
      ].slice(-100),
    };
    const written = await writeWorkspaceText(context, SECURITY_HARDENING_CHOICES_PATH, `${JSON.stringify(next, null, 2)}\n`);
    if ("error" in written) return failure(written.error);
    const output: SecurityHardeningOutput = {
      action: "choose",
      groups,
      portfolioPath: undefined,
      chosen: next.choices.map(({ group: id, option, at }) => ({ group: id, option, at })),
      codeChanged: false,
      notes: [...notes, `Recorded in ${written.shown}. The user picked ${parsed.option} for ${group.id}; no code has been changed yet.`],
    };
    return output;
  }
  const portfolio = portfolioMarkdown(groups, choices, source.origin);
  let portfolioPath: string | undefined;
  if (parsed.write) {
    const written = await writeWorkspaceText(context, SECURITY_HARDENING_PORTFOLIO_PATH, portfolio);
    if ("error" in written) return failure(written.error);
    portfolioPath = written.shown;
  }
  const output: SecurityHardeningOutput = {
    action: "propose",
    groups,
    ...(portfolioPath ? { portfolioPath } : {}),
    portfolio,
    chosen: choices.choices.map(({ group, option, at }) => ({ group, option, at })),
    codeChanged: false,
    notes,
  };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityHardeningOutputSchema.safeParse(output);
  if (!parsed.success) return "No hardening portfolio was produced.";
  const data = parsed.data;
  if (data.action === "choose") {
    return [`The user approved the pick. ${data.chosen.map((choice) => `${choice.group}: ${choice.option}`).join("; ")}.`, "Implementation may start only for the options listed.", ...data.notes].join("\n");
  }
  return [
    data.portfolioPath ? `Wrote ${data.portfolioPath}.` : "Portfolio (nothing was written).",
    "No code was changed. Ask the user which option to use for each group, then record the pick with security_hardening action choose before changing code.",
    "",
    data.portfolio ?? "",
    ...data.notes,
  ].join("\n");
}

/** A proposal that writes nothing is read-only; everything else always asks the user, with no "always allow". */
function hardeningPermission(input: unknown): ToolRuntimePermissionCapability {
  const value = input as { action?: unknown; write?: unknown } | null;
  if (value?.action === "propose" && value.write !== true) {
    return {
      readOnly: true,
      needsApproval: false,
      sideEffectScope: "none",
      riskLevel: "low",
      allowedInPlanMode: true,
      permission: { permission: "read", needsApproval: false, sideEffectScope: "none", riskLevel: "low" },
    };
  }
  // The pick cannot be pre-approved, remembered or given by Full access or the reviewer.
  return { permission: { alwaysAsk: true, askOptions: { allowAlways: false } } };
}

export const securityHardeningToolEntry: ToolEntry = {
  capability: "Hardening portfolio with tradeoffs; records the user's pick",
  metadata: {
    name: SECURITY_HARDENING_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 120_000,
    maxOutputBytes: 100_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
    allowedInPlanMode: false,
  },
  handler: securityHardeningHandler,
  formatModelContent,
  inputSchema: SecurityHardeningInputJsonSchema,
  outputSchema: SecurityHardeningOutputJsonSchema,
  runtimeInputSchema: SecurityHardeningInputSchema,
  runtimeOutputSchema: SecurityHardeningOutputSchema,
  resolvePermissionCapability: hardeningPermission,
  permission: {
    permission: "edit",
    reason: "security_hardening records the user's own pick and writes the portfolio; only the user can pick",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 100_000, maxModelBytes: 100_000, strategy: "truncate", preview: { maxBytes: 100_000, direction: "head" } },
  timeout: { defaultMs: 120_000, maxMs: 120_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_hardening was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
