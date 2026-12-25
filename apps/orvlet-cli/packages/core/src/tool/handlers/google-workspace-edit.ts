// ============================================================
// ReadGoogleSelection / ProposeGoogleEdit / ApplyGoogleEdit (specs/google-workspace-in-place-edit.md)
// ============================================================
// Edit an existing Google Doc, Sheet or Slides file in place. The Local Host holds the Google sign-in,
// keeps each proposal and makes every request. Reading and proposing write nothing; ApplyGoogleEdit
// asks every time, in every mode, on a card that shows the Host's own diff, and the Host applies only
// the proposal that card showed.

import {
  APPLY_GOOGLE_EDIT_TOOL_NAME,
  ApplyGoogleEditInputJsonSchema,
  ApplyGoogleEditInputSchema,
  ApplyGoogleEditOutputJsonSchema,
  ApplyGoogleEditOutputSchema,
  PROPOSE_GOOGLE_EDIT_TOOL_NAME,
  ProposeGoogleEditInputJsonSchema,
  ProposeGoogleEditInputSchema,
  ProposeGoogleEditOutputJsonSchema,
  ProposeGoogleEditOutputSchema,
  READ_GOOGLE_SELECTION_TOOL_NAME,
  ReadGoogleSelectionInputJsonSchema,
  ReadGoogleSelectionInputSchema,
  ReadGoogleSelectionOutputJsonSchema,
  ReadGoogleSelectionOutputSchema,
  type ApplyGoogleEditOutput,
  type GoogleWorkspacePort,
  type ModelMessageContent,
  type ProposeGoogleEditOutput,
  type ReadGoogleSelectionOutput,
} from "@orvlet/contracts";
import type { ToolEntry, ToolExecutionContext, ToolHandler, ToolInputResolutionContext, ToolInputResolutionResult } from "../types.js";

const EDIT_TIMEOUT_MS = 120_000;
const MODEL_BYTES = 24_000;
const UNAVAILABLE = "Editing Google Docs, Sheets and Slides is not available in this session.";

const editPort = (port: GoogleWorkspacePort | undefined) => (port?.edit ? port.edit.bind(port) : undefined);

const selection = (input: { file: string; paragraphs?: { from: number; to: number }; range?: string; slides?: { from: number; to: number } }) => ({
  file: input.file,
  ...(input.paragraphs ? { paragraphs: input.paragraphs } : {}),
  ...(input.range ? { range: input.range } : {}),
  ...(input.slides ? { slides: input.slides } : {}),
});

const common = {
  timeout: { defaultMs: EDIT_TIMEOUT_MS, maxMs: EDIT_TIMEOUT_MS, allowCallOverride: false },
  resultBudget: { maxInlineBytes: MODEL_BYTES, maxModelBytes: MODEL_BYTES, strategy: "truncate", preview: { maxBytes: MODEL_BYTES, direction: "head" } },
  trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
} as const;

// ── ReadGoogleSelection ──────────────────────────────────────────────────────────────────────

const readHandler: ToolHandler = async (input, context: ToolExecutionContext) => {
  const parsed = ReadGoogleSelectionInputSchema.parse(input);
  const edit = editPort(context.googleWorkspacePort);
  if (!edit) return { status: "unavailable", message: UNAVAILABLE } satisfies ReadGoogleSelectionOutput;
  const result = await edit({ action: "read", sessionId: String(context.sessionId), ...selection(parsed), abortSignal: context.abortSignal });
  if (!result.ok) return { status: "unavailable", message: result.message, code: result.code } satisfies ReadGoogleSelectionOutput;
  if (result.action !== "read") return { status: "unavailable", message: "The Host answered with something other than a selection." } satisfies ReadGoogleSelectionOutput;
  const read = result.read;
  return {
    status: "read",
    message: `Read ${read.kind} "${read.title}" at revision ${read.revision}.`,
    kind: read.kind,
    title: read.title,
    revision: read.revision,
    ...(read.range ? { range: read.range } : {}),
    ...(read.values ? { values: read.values } : {}),
    items: read.items,
    ...(read.truncated ? { truncated: true } : {}),
  } satisfies ReadGoogleSelectionOutput;
};

function formatRead(output: unknown): ModelMessageContent {
  const parsed = ReadGoogleSelectionOutputSchema.safeParse(output);
  if (!parsed.success) return "ReadGoogleSelection returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "read") return `ReadGoogleSelection unavailable: ${data.message}`;
  const lines = [`ReadGoogleSelection: ${data.message}`];
  if (data.kind === "spreadsheet") {
    lines.push(`Range ${data.range ?? ""} (rows, formulas as written):`);
    for (const row of data.values ?? []) lines.push(JSON.stringify(row));
  } else {
    for (const item of data.items ?? []) lines.push(`[${item.location}] ${item.text}`);
  }
  if (data.truncated) lines.push("(Some text was cut off; select a smaller range to edit it.)");
  lines.push("To change it, call ProposeGoogleEdit with the same file and selection; nothing is written until the user approves ApplyGoogleEdit.");
  return lines.join("\n");
}

export const readGoogleSelectionToolEntry: ToolEntry = {
  capability: "Read a selection (paragraphs, an A1 range or slides) of a Google Doc, Sheet or Slides file the user can open with Orvlet",
  metadata: {
    name: READ_GOOGLE_SELECTION_TOOL_NAME,
    description: [
      "Reads part of an existing Google Docs, Sheets or Slides file in the Google account the user connected under Settings > Connectors > Google Docs and Slides.",
      "",
      "- `file` is the docs.google.com link the user gave. Docs: optional `paragraphs {from,to}` (1-based). Sheets: required `range` (A1, e.g. Sheet1!A1:C10); formulas are returned as written. Slides: optional `slides {from,to}` (1-based); each text box has an objectId.",
      "- Orvlet can open only files it created or that the user picked with Orvlet's file picker. If the result says so, ask the user to use Pick from Google Drive in the composer's Google file menu; do not try another way.",
    ].join("\n"),
    modelInstructions: ["Use ReadGoogleSelection before proposing an edit to a Google Doc, Sheet or Slides file."],
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: EDIT_TIMEOUT_MS,
    maxOutputBytes: MODEL_BYTES,
    sideEffectScope: "network",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: readHandler,
  resolvePrivacyEgress: () => "Google Docs, Sheets and Slides (Google APIs)",
  formatModelContent: formatRead,
  inputSchema: ReadGoogleSelectionInputJsonSchema,
  outputSchema: ReadGoogleSelectionOutputJsonSchema,
  runtimeInputSchema: ReadGoogleSelectionInputSchema,
  runtimeOutputSchema: ReadGoogleSelectionOutputSchema,
  permission: {
    permission: "googleWorkspace.read",
    reason: "ReadGoogleSelection reads part of a Google file the user gave Orvlet access to",
    riskLevel: "low",
    sideEffectScope: "network",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  ...common,
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "ReadGoogleSelection was cancelled" },
};

// ── ProposeGoogleEdit ────────────────────────────────────────────────────────────────────────

const proposeHandler: ToolHandler = async (input, context: ToolExecutionContext) => {
  const parsed = ProposeGoogleEditInputSchema.parse(input);
  const edit = editPort(context.googleWorkspacePort);
  if (!edit) return { status: "unavailable", message: UNAVAILABLE } satisfies ProposeGoogleEditOutput;
  const result = await edit({ action: "propose", sessionId: String(context.sessionId), ...selection(parsed), edits: parsed.edits, abortSignal: context.abortSignal });
  if (!result.ok) return { status: "unavailable", message: result.message, code: result.code } satisfies ProposeGoogleEditOutput;
  if (result.action !== "propose") return { status: "unavailable", message: "The Host answered with something other than a proposal." } satisfies ProposeGoogleEditOutput;
  const { proposalDigest, ...proposal } = result.proposal;
  return {
    status: "proposed",
    message: `Proposed ${proposal.diff.length} change(s) to "${proposal.title}". Nothing was written. Call ApplyGoogleEdit with this proposalDigest; the user approves the exact changes first.`,
    proposalDigest,
    proposal,
  } satisfies ProposeGoogleEditOutput;
};

function formatPropose(output: unknown): ModelMessageContent {
  const parsed = ProposeGoogleEditOutputSchema.safeParse(output);
  if (!parsed.success) return "ProposeGoogleEdit returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "proposed" || !data.proposal) return `ProposeGoogleEdit unavailable: ${data.message}`;
  const lines = [`ProposeGoogleEdit: ${data.message}`, `proposalDigest: ${data.proposalDigest}`];
  for (const line of data.proposal.diff) lines.push(`- ${line.location}: ${JSON.stringify(line.before)} -> ${JSON.stringify(line.after)}`);
  return lines.join("\n");
}

export const proposeGoogleEditToolEntry: ToolEntry = {
  capability: "Prepare an edit to a selection of a Google Doc, Sheet or Slides file for the user to approve; nothing is written",
  metadata: {
    name: PROPOSE_GOOGLE_EDIT_TOOL_NAME,
    description: [
      "Prepares an in-place edit of an existing Google Docs, Sheets or Slides file. Nothing is written: the result is a proposalDigest and the changes (location, before, after).",
      "",
      "- Use the same `file` and selection as ReadGoogleSelection. `edits` is exactly one of: `paragraphs [{paragraph, text}]` (Docs, 1-based, the paragraph's new text), `values [[...]]` (Sheets, the rows of the selected range as typed; =SUM(A1:A2) makes a formula), `shapes [{objectId, text}]` (Slides).",
      "- A new proposal for the same file replaces the earlier one. Then call ApplyGoogleEdit with the proposalDigest; the user sees the changes and decides.",
    ].join("\n"),
    modelInstructions: ["Never claim a Google file was changed after ProposeGoogleEdit; only ApplyGoogleEdit with an `applied` result changes it."],
    readOnly: true,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: EDIT_TIMEOUT_MS,
    maxOutputBytes: MODEL_BYTES,
    sideEffectScope: "network",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: proposeHandler,
  // The proposed text is written to Google once approved, so privacy-filter placeholders stay in it.
  resolvePrivacyEgress: () => "Google Docs, Sheets and Slides (Google APIs)",
  formatModelContent: formatPropose,
  inputSchema: ProposeGoogleEditInputJsonSchema,
  outputSchema: ProposeGoogleEditOutputJsonSchema,
  runtimeInputSchema: ProposeGoogleEditInputSchema,
  runtimeOutputSchema: ProposeGoogleEditOutputSchema,
  permission: {
    permission: "googleWorkspace.propose",
    reason: "ProposeGoogleEdit reads the selection again and prepares changes; it writes nothing",
    riskLevel: "low",
    sideEffectScope: "network",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  ...common,
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "ProposeGoogleEdit was cancelled; nothing was written" },
};

// ── ApplyGoogleEdit ──────────────────────────────────────────────────────────────────────────

async function resolveApplyInput(input: unknown, context: ToolInputResolutionContext): Promise<ToolInputResolutionResult> {
  const parsed = ApplyGoogleEditInputSchema.safeParse(input);
  // An invalid call is reported by input validation, not by an approval for something that cannot run.
  if (!parsed.success) return { result: true, input };
  if (context.planMode === true) {
    return { result: false, errorCode: 1, message: "Plan mode does not change Google files. Leave Plan mode to apply the edit. Nothing was changed." };
  }
  const edit = editPort(context.googleWorkspacePort);
  if (!edit) return { result: false, errorCode: 1, message: `${UNAVAILABLE} Nothing was changed.` };
  const described = await edit({ action: "describe", sessionId: context.sessionId ?? "", proposalDigest: parsed.data.proposalDigest });
  if (!described.ok) return { result: false, errorCode: 1, message: `${described.message}` };
  if (described.action !== "describe") return { result: false, errorCode: 1, message: "The Host did not describe the proposal. Nothing was changed." };
  // The card shows the Host's proposal; whatever the model wrote into `proposal` is replaced.
  const { proposalDigest: _digest, ...proposal } = described.proposal;
  return { result: true, input: { proposalDigest: parsed.data.proposalDigest, proposal } };
}

const applyHandler: ToolHandler = async (input, context: ToolExecutionContext) => {
  const parsed = ApplyGoogleEditInputSchema.parse(input);
  if (!parsed.proposal) {
    return { status: "unavailable", message: "The edit was not prepared for approval, so nothing was changed." } satisfies ApplyGoogleEditOutput;
  }
  const edit = editPort(context.googleWorkspacePort);
  if (!edit) return { status: "unavailable", message: UNAVAILABLE } satisfies ApplyGoogleEditOutput;
  // The Host applies only when this is still its current proposal and the approved diff is its diff.
  const result = await edit({
    action: "apply",
    sessionId: String(context.sessionId),
    proposalDigest: parsed.proposalDigest,
    shownDiff: parsed.proposal.diff,
    abortSignal: context.abortSignal,
  });
  if (!result.ok) {
    return {
      status: result.code === "stale" ? "stale" : "unavailable",
      message: result.code === "stale" ? `${result.message} Nothing was changed.` : result.message,
      code: result.code,
    } satisfies ApplyGoogleEditOutput;
  }
  if (result.action !== "apply") return { status: "unavailable", message: "The Host answered with something other than an edit result." } satisfies ApplyGoogleEditOutput;
  const { revision, readbackMatches } = result.applied;
  return {
    status: readbackMatches ? "applied" : "readbackMismatch",
    message: readbackMatches
      ? `Applied to "${parsed.proposal.title}" and read back; Google keeps the change in the file's version history.`
      : `Google accepted the edit to "${parsed.proposal.title}", but reading it back did not match. Ask the user to check the file.`,
    revision,
    readbackMatches,
  } satisfies ApplyGoogleEditOutput;
};

function formatApply(output: unknown): ModelMessageContent {
  const parsed = ApplyGoogleEditOutputSchema.safeParse(output);
  if (!parsed.success) return "ApplyGoogleEdit returned an invalid result.";
  const data = parsed.data;
  return [`ApplyGoogleEdit ${data.status}: ${data.message}`, ...(data.revision ? [`Revision: ${data.revision}`] : [])].join("\n");
}

export const applyGoogleEditToolEntry: ToolEntry = {
  capability: "Apply an approved edit to a Google Doc, Sheet or Slides file in place, revision-checked and read back",
  metadata: {
    name: APPLY_GOOGLE_EDIT_TOOL_NAME,
    description: [
      "Applies a proposal from ProposeGoogleEdit to the Google file after the user approves the exact changes (location, before, after).",
      "",
      "- Pass only `proposalDigest`. If the user declines, nothing is sent to Google.",
      "- `stale` means the file changed since it was read: read it again and propose again. A replaced or used proposal is refused; propose again.",
    ].join("\n"),
    modelInstructions: ["Report the Google file as changed only when ApplyGoogleEdit says applied."],
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: EDIT_TIMEOUT_MS,
    maxOutputBytes: MODEL_BYTES,
    sideEffectScope: "network",
    riskLevel: "high",
    needsApproval: true,
  },
  handler: applyHandler,
  resolveInput: resolveApplyInput,
  resolvePrivacyEgress: () => "Google Docs, Sheets and Slides (Google APIs)",
  resolvePermissionCapability: () => ({
    readOnly: false,
    destructive: false,
    allowedInPlanMode: false,
    needsApproval: true,
    riskLevel: "high",
    sideEffectScope: "network",
  }),
  // Every edit asks; the approval is never narrowed to a pass.
  prepareApproval: () => ({ gate: "ask" }),
  formatModelContent: formatApply,
  inputSchema: ApplyGoogleEditInputJsonSchema,
  outputSchema: ApplyGoogleEditOutputJsonSchema,
  runtimeInputSchema: ApplyGoogleEditInputSchema,
  runtimeOutputSchema: ApplyGoogleEditOutputSchema,
  permission: {
    permission: "googleWorkspace.edit",
    reason: "ApplyGoogleEdit changes a file in the user's Google account",
    riskLevel: "high",
    sideEffectScope: "network",
    needsApproval: true,
    patternSources: ["toolName"],
    // Every edit shows its own changes; there is no standing permission.
    denyPriority: "beforeAsk",
    alwaysAsk: true,
    askOptions: { allowAlways: false },
  },
  ...common,
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "ApplyGoogleEdit was cancelled; the file may already have changed in Google" },
};

export const googleWorkspaceEditToolEntries: readonly ToolEntry[] = [readGoogleSelectionToolEntry, proposeGoogleEditToolEntry, applyGoogleEditToolEntry];
