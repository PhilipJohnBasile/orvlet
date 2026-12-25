// ============================================================
// CreateMotion / EditMotion / ReadMotion (specs/editable-motion.md, "Agent tools", row 1574)
// ============================================================
// Code-authored editable animated explainers. The model authors an outline (titled scenes with a
// heading, text and an optional chart) from content the user selected or pasted; the owning Host
// builds and stores the editable motion document of this task. Revisions are scoped operations
// against a named version, so a stale base is refused instead of overwriting a newer edit. The
// document opens in the design canvas (/design → Animations) for preview and MP4 export.

import {
  CREATE_MOTION_TOOL_NAME,
  CreateMotionInputJsonSchema,
  CreateMotionInputSchema,
  EDIT_MOTION_TOOL_NAME,
  EditMotionInputJsonSchema,
  EditMotionInputSchema,
  MotionToolOutputJsonSchema,
  MotionToolOutputSchema,
  MotionUnavailableError,
  READ_MOTION_TOOL_NAME,
  ReadMotionInputJsonSchema,
  ReadMotionInputSchema,
  type ModelMessageContent,
  type MotionPort,
  type MotionToolOutput,
} from "@orvlet/contracts";
import { motionOperationsSchema } from "@orvlet/shared/motion";
import type { OrvletMotionOperation, OrvletMotionResponse } from "@orvlet/shared";
import type { ToolEntry, ToolExecutionContext, ToolHandler } from "../types.js";

export const MOTION_TOOL_NAMES: ReadonlySet<string> = new Set([CREATE_MOTION_TOOL_NAME, EDIT_MOTION_TOOL_NAME, READ_MOTION_TOOL_NAME]);

const MOTION_TOOL_TIMEOUT_MS = 30_000;
const MOTION_MODEL_BYTES = 24_000;
type MotionOutput = MotionToolOutput;

function zodMessage(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  return error.issues
    .slice(0, 6)
    .map((issue) => `${issue.path.length ? issue.path.map(String).join(".") : "input"}: ${issue.message}`)
    .join("; ");
}

async function call(context: ToolExecutionContext, operation: OrvletMotionOperation): Promise<MotionOutput> {
  const port: MotionPort | undefined = context.motionPort;
  if (!port) return { status: "unavailable", error: "Editable motion is not available in this session." };
  let response: OrvletMotionResponse;
  try {
    response = await port.request({
      sessionId: String(context.sessionId),
      toolCallId: String(context.toolCallId),
      operation,
      abortSignal: context.abortSignal,
    });
  } catch (error) {
    if (context.abortSignal.aborted) throw error;
    if (error instanceof MotionUnavailableError) return { status: "unavailable", error: error.message };
    return { status: "failed", error: error instanceof Error ? error.message : String(error) };
  }
  if (!response.ok) {
    return { status: response.code === "unavailable" ? "unavailable" : response.code === "failed" ? "failed" : "refused", response };
  }
  return { status: "success", response };
}

const createMotionHandler: ToolHandler = async (input, context) => {
  const parsed = CreateMotionInputSchema.safeParse(input);
  if (!parsed.success) return { status: "refused", error: `The outline is not valid: ${zodMessage(parsed.error)}` } satisfies MotionOutput;
  return call(context, { kind: "create", outline: parsed.data });
};

const editMotionHandler: ToolHandler = async (input, context) => {
  const parsed = EditMotionInputSchema.parse(input);
  // Validate the operations here too, so the model gets a precise message; the Host validates again.
  const operations = motionOperationsSchema.safeParse(parsed.operations);
  if (!operations.success) return { status: "refused", error: `The operations are not valid: ${zodMessage(operations.error)}` } satisfies MotionOutput;
  return call(context, { kind: "edit", docId: parsed.docId, baseVersionHash: parsed.baseVersionHash, operations: operations.data });
};

const readMotionHandler: ToolHandler = async (input, context) => {
  const parsed = ReadMotionInputSchema.parse(input);
  return call(context, parsed.docId ? { kind: "read", docId: parsed.docId } : { kind: "list" });
};

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

export function formatMotionModelContent(output: unknown): ModelMessageContent {
  const parsed = MotionToolOutputSchema.safeParse(output);
  if (!parsed.success) return "The motion tool returned an invalid result.";
  const data = parsed.data;
  const response = data.response;
  if (!response || !response.ok) {
    const message = response && !response.ok ? response.errorMessage : (data.error ?? "unknown error");
    const head = response && !response.ok && response.headHash ? ` The current versionHash is ${response.headHash}; call ReadMotion and make the edit on it.` : "";
    return `Motion ${data.status}: ${message}${head}`;
  }
  if ("documents" in response) {
    if (response.documents.length === 0) return "This task has no animations yet. Create one with CreateMotion.";
    return [
      `Animations of this task (${response.documents.length}):`,
      ...response.documents.map((doc) => `- ${doc.docId}: "${doc.title}", ${seconds(doc.durationMs)}, head ${doc.headHash}`),
    ].join("\n");
  }
  const doc = response.document;
  const lines = [
    `${doc.created === false ? "Existing animation (this request already created it)" : "Animation"} "${doc.title}" docId ${doc.docId}, versionHash ${doc.versionHash}${doc.versionHash === doc.headHash ? " (current)" : ""}, ${doc.versions} version(s), ${doc.width}x${doc.height} at ${doc.fps} fps, ${seconds(doc.durationMs)}.`,
    ...doc.scenes.flatMap((scene) => [
      `Scene ${scene.id} "${scene.name}" at ${seconds(scene.startMs)} for ${seconds(scene.durationMs)}:`,
      ...scene.elements.map((element) =>
        element.type === "text"
          ? `  - ${element.id} text: ${JSON.stringify(element.text)}`
          : element.type === "chart"
            ? `  - ${element.id} chart: ${(element.points ?? []).map((point) => `${point.label}=${point.value}`).join(", ")}`
            : `  - ${element.id} ${element.type}`,
      ),
    ]),
    `To revise it, call EditMotion with exactly {"docId":"${doc.docId}","baseVersionHash":"${doc.versionHash}","operations":[...]} using the element and scene ids above.`,
    "The user previews and exports it to MP4 in the design canvas (/design → Animations).",
  ];
  return lines.join("\n");
}

const sharedEntry = {
  formatModelContent: formatMotionModelContent,
  outputSchema: MotionToolOutputJsonSchema,
  runtimeOutputSchema: MotionToolOutputSchema,
  resultBudget: {
    maxInlineBytes: MOTION_MODEL_BYTES,
    maxModelBytes: MOTION_MODEL_BYTES,
    strategy: "truncate" as const,
    preview: { maxBytes: MOTION_MODEL_BYTES, direction: "head" as const },
  },
  timeout: { kind: "timed" as const, defaultMs: MOTION_TOOL_TIMEOUT_MS, maxMs: MOTION_TOOL_TIMEOUT_MS, allowCallOverride: false },
  trace: { required: true as const, propagateToAdapters: false, recordInput: "summary" as const, recordOutput: "summary" as const },
};

// Writes only this task's own motion store on the Host (no workspace file), like a stored suggestion.
const writePermission = (name: string) => ({
  permission: "motion.write",
  reason: `${name} changes only this task's own editable animations; nothing is exported or sent`,
  riskLevel: "low" as const,
  sideEffectScope: "session" as const,
  needsApproval: false,
  patternSources: ["toolName" as const],
  alwaysAllowPatternSources: ["toolName" as const],
  denyPriority: "beforeAsk" as const,
});

export const createMotionToolEntry: ToolEntry = {
  ...sharedEntry,
  capability: "Create an editable animated explainer (timed text and chart scenes) for this task",
  metadata: {
    name: CREATE_MOTION_TOOL_NAME,
    description: [
      "Creates an editable animated explainer for this task from content the user selected or gave you: titled scenes, each with a heading, a short text and optionally a bar or line chart. Text reveals left to right and charts grow.",
      "",
      "- Use the user's own words and numbers; do not invent data. One idea per scene, 2 to 6 scenes, durationMs 2000 to 5000 each.",
      "- The result lists every scene and element id and the versionHash; revise with EditMotion.",
      "- The user previews it and exports MP4 in the design canvas (/design → Animations). You cannot export it yourself.",
    ].join("\n"),
    modelInstructions: ["Use CreateMotion when the user asks for an animation, animated explainer or video of selected content; then tell them to open /design → Animations to preview and export."],
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: MOTION_TOOL_TIMEOUT_MS,
    maxOutputBytes: MOTION_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: createMotionHandler,
  inputSchema: CreateMotionInputJsonSchema,
  runtimeInputSchema: CreateMotionInputSchema,
  permission: writePermission(CREATE_MOTION_TOOL_NAME),
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "CreateMotion was cancelled" },
};

export const editMotionToolEntry: ToolEntry = {
  ...sharedEntry,
  capability: "Revise words, chart values and timing of an editable animation, scoped to named elements",
  metadata: {
    name: EDIT_MOTION_TOOL_NAME,
    description: [
      "Revises an animation made by CreateMotion with scoped operations against a version you read. Only the named elements and scenes change.",
      "",
      "- Operations: setText {elementId, text}, setChartPoint {elementId, label, value}, setSceneDuration {sceneId, durationMs}, setElementStyle {elementId, style}, setElementBox {elementId, x?, y?, w?, h?}, removeElement {elementId}.",
      "- Pass the versionHash from the last CreateMotion, EditMotion or ReadMotion result as baseVersionHash. If the user changed it since, the edit is refused: call ReadMotion and redo the edit on the new version.",
    ].join("\n"),
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: MOTION_TOOL_TIMEOUT_MS,
    maxOutputBytes: MOTION_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: editMotionHandler,
  inputSchema: EditMotionInputJsonSchema,
  runtimeInputSchema: EditMotionInputSchema,
  permission: writePermission(EDIT_MOTION_TOOL_NAME),
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "EditMotion was cancelled" },
};

export const readMotionToolEntry: ToolEntry = {
  ...sharedEntry,
  capability: "List this task's animations or read one with its scene and element ids",
  metadata: {
    name: READ_MOTION_TOOL_NAME,
    description: "Lists this task's editable animations (no docId) or reads one (docId): its current versionHash, scenes, element ids, texts and chart values.",
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: MOTION_TOOL_TIMEOUT_MS,
    maxOutputBytes: MOTION_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: readMotionHandler,
  inputSchema: ReadMotionInputJsonSchema,
  runtimeInputSchema: ReadMotionInputSchema,
  permission: {
    permission: "motion.read",
    reason: "ReadMotion only reads this task's animations",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "ReadMotion was cancelled" },
};
