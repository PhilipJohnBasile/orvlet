// ============================================================
// ExportGoogleWorkspace Tool Handler (specs/google-docs-slides-export.md)
// ============================================================
// Creates a native, editable Google Docs document or Google Slides deck in the Google account the
// user connected in Settings. The Local Host holds the sign-in and makes every Google request; the
// tool asks the user every time, in every mode, naming the account and showing the content.

import {
  ExportGoogleWorkspaceInputJsonSchema,
  ExportGoogleWorkspaceInputSchema,
  ExportGoogleWorkspaceOutputJsonSchema,
  ExportGoogleWorkspaceOutputSchema,
  GOOGLE_WORKSPACE_EXPORT_TOOL_NAME,
  type ExportGoogleWorkspaceOutput,
  type ModelMessageContent,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler, ToolInputResolutionContext, ToolInputResolutionResult } from "../types.js";

const EXPORT_TIMEOUT_MS = 200_000;
const EXPORT_MODEL_BYTES = 8_000;

const DESCRIPTION = [
  "Creates a native, editable Google Docs document or Google Slides deck in the Google account the user connected under Settings > Connectors > Google Docs and Slides.",
  "",
  "- The user is asked before anything is created and sees the account and the content. If they decline, nothing is sent to Google.",
  "- `kind` is `document` (headings, paragraphs and bulleted or numbered lists with bold, italic, code and links) or `deck` (slides with a title and bullet points). Tables, images and speaker notes are not supported and are refused; do not try to work around that.",
  "- Nothing is retried. If the result says `uncertain`, a file may exist: tell the user to check Google Drive and do not call this tool again until they confirm.",
  "- Calling it again with the same content in this task reuses the earlier file instead of creating a second one. Pass a new `requestId` only when the user asks for another copy.",
  "- This is not a way to upload or copy an existing file; it writes the content you give it.",
].join("\n");

async function resolveInput(input: unknown, context: ToolInputResolutionContext): Promise<ToolInputResolutionResult> {
  const parsed = ExportGoogleWorkspaceInputSchema.safeParse(input);
  // An invalid call is reported by input validation, not by an approval for something that cannot run.
  if (!parsed.success) return { result: true, input };
  if (context.planMode === true) {
    return { result: false, errorCode: 1, message: "Plan mode does not create files in Google. Leave Plan mode to export. Nothing was created." };
  }
  const port = context.googleWorkspacePort;
  if (!port) {
    return { result: false, errorCode: 1, message: "Google Docs and Slides export is not available in this session. Nothing was created." };
  }
  const described = await port.describe({ sessionId: context.sessionId ?? "" });
  if (!described.ok) return { result: false, errorCode: 1, message: `${described.message} Nothing was created.` };
  // The account the approval names is the one the Host will use; a value the model set is replaced.
  return { result: true, input: { ...parsed.data, account: described.identity } };
}

const handler: ToolHandler = async (input, context) => {
  const parsed = ExportGoogleWorkspaceInputSchema.parse(input);
  const port = context.googleWorkspacePort;
  // The account is filled by the runtime before the user is asked; without it nothing was approved.
  if (!parsed.account) {
    return { status: "unavailable", message: "The export was not prepared for approval, so nothing was created." } satisfies ExportGoogleWorkspaceOutput;
  }
  if (!port) {
    return { status: "unavailable", message: "Google Docs and Slides export is not available in this session." } satisfies ExportGoogleWorkspaceOutput;
  }
  const result = await port.export({
    sessionId: String(context.sessionId),
    kind: parsed.kind,
    content: parsed.content,
    ...(parsed.folderId ? { folderId: parsed.folderId } : {}),
    ...(parsed.requestId ? { requestId: parsed.requestId } : {}),
    ...(parsed.acknowledgeUncertain ? { acknowledgeUncertain: true } : {}),
    abortSignal: context.abortSignal,
  });
  if (!result.ok) return { status: "unavailable", message: result.message } satisfies ExportGoogleWorkspaceOutput;
  return {
    status: result.status,
    message: result.message,
    ...(result.identity ? { account: result.identity } : {}),
    ...(result.remoteId ? { remoteId: result.remoteId } : {}),
    ...(result.url ? { url: result.url } : {}),
    ...(result.mismatches ? { mismatches: result.mismatches } : {}),
  } satisfies ExportGoogleWorkspaceOutput;
};

function formatModelContent(output: unknown): ModelMessageContent {
  const parsed = ExportGoogleWorkspaceOutputSchema.safeParse(output);
  if (!parsed.success) return "ExportGoogleWorkspace returned an invalid result.";
  const data = parsed.data;
  const lines = [`ExportGoogleWorkspace ${data.status}: ${data.message}`];
  if (data.account) lines.push(`Account: ${data.account}`);
  if (data.url) lines.push(`Link: ${data.url}`);
  if (data.mismatches?.length) lines.push(`Readback differences:\n${data.mismatches.map((line) => `- ${line}`).join("\n")}`);
  return lines.join("\n");
}

export const googleWorkspaceExportToolEntry: ToolEntry = {
  capability: "Create a native editable Google Docs document or Google Slides deck in the user's connected Google account, after the user approves",
  metadata: {
    name: GOOGLE_WORKSPACE_EXPORT_TOOL_NAME,
    description: DESCRIPTION,
    modelInstructions: [
      "Use ExportGoogleWorkspace only when the user asks for a Google Docs document or Google Slides deck.",
      "Never claim a file was created unless the result says verified.",
    ],
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: EXPORT_TIMEOUT_MS,
    maxOutputBytes: EXPORT_MODEL_BYTES,
    sideEffectScope: "network",
    riskLevel: "high",
    needsApproval: true,
  },
  handler,
  resolveInput,
  // The content leaves this Mac for Google, so the privacy filter's placeholders are restored only after the user approved.
  resolvePrivacyEgress: () => "Google Docs and Slides (Google APIs)",
  // Plan mode never exports: creating a file in the user's Google account is a change.
  resolvePermissionCapability: () => ({
    readOnly: false,
    destructive: false,
    allowedInPlanMode: false,
    needsApproval: true,
    riskLevel: "high",
    sideEffectScope: "network",
  }),
  // Every export asks; the approval is never narrowed to a pass.
  prepareApproval: () => ({ gate: "ask" }),
  inputSchema: ExportGoogleWorkspaceInputJsonSchema,
  outputSchema: ExportGoogleWorkspaceOutputJsonSchema,
  runtimeInputSchema: ExportGoogleWorkspaceInputSchema,
  runtimeOutputSchema: ExportGoogleWorkspaceOutputSchema,
  formatModelContent,
  permission: {
    permission: "googleWorkspace.export",
    reason: "ExportGoogleWorkspace sends the content to the user's Google account and creates a file there",
    riskLevel: "high",
    sideEffectScope: "network",
    needsApproval: true,
    patternSources: ["toolName"],
    // Every export names its own account and content; there is no standing permission.
    denyPriority: "beforeAsk",
    alwaysAsk: true,
    askOptions: { allowAlways: false },
  },
  resultBudget: {
    maxInlineBytes: EXPORT_MODEL_BYTES,
    maxModelBytes: EXPORT_MODEL_BYTES,
    strategy: "truncate",
    preview: { maxBytes: EXPORT_MODEL_BYTES, direction: "head" },
  },
  timeout: { defaultMs: EXPORT_TIMEOUT_MS, maxMs: EXPORT_TIMEOUT_MS, allowCallOverride: false },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "ExportGoogleWorkspace was cancelled; a file may already exist in Google Drive",
  },
  trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
};
