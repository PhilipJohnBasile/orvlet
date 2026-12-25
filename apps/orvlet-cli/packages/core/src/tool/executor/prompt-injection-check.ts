// Prompt-injection warnings on tool results (specs/prompt-injection-warnings.md): content from the
// web, MCP servers, files outside the workspace and knowledge collections is scanned by the local
// heuristic detector. A flagged result gets a note for the model (and the transcript, where the
// renderer shows a badge). With the "ask" setting the user decides whether the model sees it.

import { isAbsolute, relative, resolve } from "node:path";
import {
  KNOWLEDGE_SEARCH_TOOL_NAME,
  modelMessageContentToText,
  traceContextToLogContext,
  type ModelMessageContent,
  type PermissionBrokerRequest,
  type TraceContext,
} from "@orvlet/contracts";
import {
  formatPromptInjectionNote,
  type PromptInjectionOnDetection,
} from "@orvlet/shared/prompt-injection";
import {
  heuristicPromptInjectionDetector,
  type PromptInjectionDetector,
  type PromptInjectionScan,
  type PromptInjectionSourceKind,
} from "../../security/prompt-injection.js";
import type { ExecutableToolCall, ToolEntry, ToolResultSerialization } from "../types.js";
import { emitPermissionRequested, emitPermissionResolved } from "./events.js";
import type { ToolExecutorDeps } from "./types.js";
import { UNTRUSTED_WEB_CONTENT_TOOL_NAMES } from "./untrusted-web-content.js";

/** Pseudo tool name of the "ask before continuing" approval. */
export const PROMPT_INJECTION_CHECK_TOOL_NAME = "PromptInjectionCheck";
export const PROMPT_INJECTION_WITHHELD_TEXT =
  "The result was withheld: it was flagged as a possible prompt injection and the user chose not to pass it to the model.";

function isInside(root: string, path: string): boolean {
  const offset = relative(root, path);
  return offset === "" || (!offset.startsWith("..") && !isAbsolute(offset));
}

/** Which untrusted source a successful result comes from; undefined means it is not scanned. */
export function promptInjectionSourceFor(
  entry: Pick<ToolEntry, "metadata">,
  input: unknown,
  paths: { workingDirectory: string; workspaceRoot: string; memoryRoot?: string },
): PromptInjectionSourceKind | undefined {
  const name = entry.metadata.name;
  if (UNTRUSTED_WEB_CONTENT_TOOL_NAMES.has(name)) return "web";
  if (entry.metadata.mcpPresentation || name.startsWith("mcp__") || name.startsWith("mcpapp__")) return "mcp";
  if (name === KNOWLEDGE_SEARCH_TOOL_NAME) return "knowledge";
  if (name === "Read" && typeof input === "object" && input !== null) {
    const filePath = (input as { file_path?: unknown }).file_path;
    if (typeof filePath !== "string" || filePath.trim() === "") return undefined;
    const absolute = resolve(paths.workingDirectory, filePath);
    if (isInside(paths.workspaceRoot, absolute)) return undefined;
    // The project's memory is Orvlet's own store, not outside content.
    if (paths.memoryRoot && isInside(paths.memoryRoot, absolute)) return undefined;
    return "file_outside_workspace";
  }
  return undefined;
}

function appendToModelContent(content: ModelMessageContent, note: string): ModelMessageContent {
  if (typeof content === "string") return `${content}\n\n${note}`;
  return [...content, { type: "text", text: note }];
}

async function askToContinue(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  source: PromptInjectionSourceKind,
  scan: PromptInjectionScan,
  traceContext: TraceContext,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const requestId = `perm_${crypto.randomUUID()}`;
  const checkCall: ExecutableToolCall = { ...toolCall, name: PROMPT_INJECTION_CHECK_TOOL_NAME };
  const input = {
    tool: toolCall.name,
    source,
    signals: scan.signals.map((item) => item.label),
  };
  const reason = `This ${toolCall.name} result looks like a prompt-injection attempt (${input.signals.join("; ")}). Pass it to the model?`;
  await emitPermissionRequested(deps, checkCall, input, requestId, "high", reason, [], traceContext, {
    optionsPolicy: "no-always-allow",
  });
  let allowed = false;
  let resolutionReason = "Withheld from the model";
  try {
    const result = await deps.permissionBroker.requestPermission(
      {
        input,
        mode: deps.getMode(),
        reason,
        requestId,
        requestedAt: new Date(),
        riskLevel: "high",
        ruleId: "security.promptInjectionCheck",
        sessionId: deps.sessionId,
        optionsPolicy: "no-always-allow",
        toolCallId: toolCall.id as PermissionBrokerRequest["toolCallId"],
        toolName: PROMPT_INJECTION_CHECK_TOOL_NAME,
        traceId: traceContext.traceId,
        turnId: traceContext.turnId ?? deps.turnId,
      },
      { ...(signal ? { signal } : {}), timeoutMs: deps.permissionTimeoutMs },
    );
    allowed = result.decision === "allow";
    resolutionReason = allowed ? "Passed to the model" : (result.reason ?? resolutionReason);
  } catch (error) {
    // No approval surface (headless, cancelled, timed out) counts as Deny.
    allowed = false;
    resolutionReason = error instanceof Error ? error.message : "The approval request failed.";
  }
  await emitPermissionResolved(
    deps,
    checkCall,
    requestId,
    { decision: allowed ? "allow" : "deny", reason: resolutionReason, resolvedAt: new Date() },
    traceContext,
  );
  return allowed;
}

/**
 * Scans a successful result from an untrusted source and, when it is flagged, appends the note to
 * the model and display text (or withholds it after a denied ask). Returns the serialization to use.
 */
export async function applyPromptInjectionCheck(input: {
  deps: ToolExecutorDeps;
  toolCall: ExecutableToolCall;
  entry: ToolEntry;
  toolInput: unknown;
  serialization: ToolResultSerialization;
  traceContext: TraceContext;
  signal?: AbortSignal;
  detector?: PromptInjectionDetector;
}): Promise<ToolResultSerialization> {
  const { deps, toolCall, entry, serialization, traceContext } = input;
  const onDetection: PromptInjectionOnDetection = deps.promptInjectionOnDetection ?? "warn";
  if (onDetection === "off") return serialization;
  const source = promptInjectionSourceFor(entry, input.toolInput, {
    workingDirectory: deps.getWorkingDirectory(),
    workspaceRoot: deps.getWorkspaceRoot(),
    ...(deps.getMemoryRoot?.() ? { memoryRoot: deps.getMemoryRoot()! } : {}),
  });
  if (!source) return serialization;
  const modelContent = serialization.modelContent ?? serialization.content;
  const text = modelMessageContentToText(modelContent);
  if (text.trim() === "") return serialization;
  const scan = (input.detector ?? heuristicPromptInjectionDetector).scan(text);
  if (!scan.flagged) return serialization;

  deps.logger?.warn("Tool result flagged as a possible prompt injection", {
    ...traceContextToLogContext(traceContext),
    event: "tool.prompt_injection.flagged",
    module: "core.tool.executor",
    status: "completed",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    source,
    score: scan.score,
    signals: scan.signals.map((signal) => signal.id).join(","),
  });

  const note = formatPromptInjectionNote(
    source,
    scan.signals.map((signal) => signal.label),
  );
  if (onDetection === "ask") {
    const allowed = await askToContinue(deps, toolCall, source, scan, traceContext, input.signal);
    if (!allowed) {
      const content = `${PROMPT_INJECTION_WITHHELD_TEXT}\n\n${note}`;
      return {
        ...serialization,
        content,
        modelContent: content,
        returnedBytes: Buffer.byteLength(content, "utf8"),
      };
    }
  }
  const content = `${serialization.content}\n\n${note}`;
  return {
    ...serialization,
    content,
    modelContent: appendToModelContent(modelContent, note),
    returnedBytes: Buffer.byteLength(content, "utf8"),
  };
}
