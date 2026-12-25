// Tolerant extractor for ACP-reported subagents, task tool kinds, native child sessions, and batches
// (specs/external-agents.md, "Provider-reported child tasks (row 3103)").
// Pure: reads only fields reported by the agent; never guesses missing prompts, roles, or results.
import type {
  ExternalAgentChildState,
  ExternalAgentChildStatus,
  ExternalAgentChildStep,
  ExternalAgentToolCallState,
} from "@orvlet/contracts";
import type { AcpSubagentRecord } from "@orvlet/shared/dec2026-acp-v135";
import { asRecord, contentBlockText } from "./acp-wire.js";
import {
  looksLikeAcpV135SubagentRecord,
  parseAcpV135SubagentRecord,
} from "./acp-v135.js";
import {
  CHILD_UPDATE_TYPES,
  TASK_TOOL_NAMES,
  childStatusOf,
  findBatchEntries,
  isObjectRecord,
  isTaskLikeToolCall,
  mergeChildState,
  parseReportedSteps,
  pickExplicitResult,
  pickNativeSessionId,
  pickPrompt,
  pickRole,
  stepStatusOf,
  trimmedString,
} from "./acp-subagent-helpers.js";

/** Maps a validated ACP v1.35 `AcpSubagentRecord` onto an `ExternalAgentChildState`. */
function mapAcpV135SubagentStatus(status: AcpSubagentRecord["status"]): ExternalAgentChildStatus {
  switch (status) {
    case "running":
      return "in_progress";
    case "waiting":
      return "pending";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "incomplete";
  }
}

export function acpV135SubagentToChildState(
  record: AcpSubagentRecord,
  previous?: ExternalAgentChildState,
  explicitResult?: string,
): ExternalAgentChildState {
  const status = mapAcpV135SubagentStatus(record.status);
  const trimmedResult =
    (status === "completed" || status === "failed") && explicitResult?.trim()
      ? explicitResult.trim()
      : undefined;
  return mergeChildState(previous, {
    id: previous?.id ?? record.subagentId,
    rawChildId: record.subagentId,
    nativeSessionId: record.subagentId,
    sourceKind: "native_child_session",
    role: record.role,
    status,
    steps: [],
    ...(trimmedResult ? { result: trimmedResult } : {}),
    ...(record.status === "cancelled" ? { incompleteReason: "Cancelled by external agent." } : {}),
  });
}

/** Extracts direct native child-session or subagent `session/update` notifications. */
export function extractDirectAcpChildUpdates(
  update: Record<string, unknown>,
  knownChildren: Map<string, ExternalAgentChildState>,
  expectedParentSessionId?: string,
): ExternalAgentChildState[] {
  const updateType = trimmedString(update.sessionUpdate);
  const meta = isObjectRecord(update._meta) ? update._meta : undefined;
  const subagentMeta = isObjectRecord(meta?.subagent) ? meta.subagent : undefined;
  const directSubagent = isObjectRecord(update.subagent) ? update.subagent : undefined;
  const hasV135DirectSubagent = directSubagent !== undefined && looksLikeAcpV135SubagentRecord(directSubagent);
  if (!updateType || (!CHILD_UPDATE_TYPES.has(updateType) && !subagentMeta && !hasV135DirectSubagent)) return [];

  // ACP v1.35 strict subagent record branch: fail closed on invalid schema or foreign parentSessionId
  // so malformed or cross-session records never fall through to permissive legacy extraction.
  const strippedTopLevel = (() => {
    const copy: Record<string, unknown> = { ...update };
    delete copy.sessionUpdate;
    delete copy.sessionId;
    delete copy.result;
    delete copy.output;
    delete copy.content;
    delete copy._meta;
    return copy;
  })();
  const v135Candidate = hasV135DirectSubagent
    ? directSubagent
    : subagentMeta && looksLikeAcpV135SubagentRecord(subagentMeta)
      ? subagentMeta
      : looksLikeAcpV135SubagentRecord(strippedTopLevel)
        ? strippedTopLevel
        : undefined;
  if (v135Candidate && looksLikeAcpV135SubagentRecord(v135Candidate)) {
    if (
      v135Candidate === strippedTopLevel &&
      update.sessionId !== undefined &&
      expectedParentSessionId !== undefined &&
      update.sessionId !== expectedParentSessionId
    ) {
      return [];
    }
    const parsed = parseAcpV135SubagentRecord(v135Candidate, expectedParentSessionId);
    if (!parsed) return [];
    const explicitContent = update.content ? [contentBlockText(update.content)].filter(Boolean) : [];
    const explicitResult = pickExplicitResult(update.output ?? update.result, explicitContent);
    const owner = [...knownChildren.values()].find(
      (child) => child.rawChildId === parsed.subagentId || child.nativeSessionId === parsed.subagentId,
    );
    const merged = acpV135SubagentToChildState(parsed, owner, explicitResult);
    knownChildren.set(merged.id, merged);
    return [merged];
  }

  const source = subagentMeta
    ? { ...update, ...subagentMeta }
    : directSubagent
      ? { ...directSubagent, ...update }
      : update;
  const batchRaw = findBatchEntries(source, asRecord(source.output), meta);
  if (batchRaw) {
    const batchId = wireId(source.batchId) ?? wireId(source.id);
    if (!batchId) return [];
    const results: ExternalAgentChildState[] = [];
    const validEntries = batchRaw.filter(isObjectRecord);
    for (let index = 0; index < validEntries.length; index += 1) {
      const entry = validEntries[index]!;
      const rawChildId =
        wireId(entry.childId) ??
        wireId(entry.id) ??
        wireId(entry.agentId) ??
        wireId(entry.childSessionId);
      if (!rawChildId) continue;
      const id = rawChildId;
      const stepsInfo = parseReportedSteps(entry.steps);
      const status = childStatusOf(entry.status, "in_progress");
      const result = status === "completed" || status === "failed" ? pickExplicitResult(entry, []) : undefined;
      const merged = mergeChildState(knownChildren.get(id), {
        id,
        rawChildId,
        sourceKind: "batch",
        batchId,
        batchIndex: index,
        batchSize: validEntries.length,
        ...(pickNativeSessionId(entry, entry) ? { nativeSessionId: pickNativeSessionId(entry, entry)! } : {}),
        ...(pickRole(entry) ? { role: pickRole(entry)! } : {}),
        ...(trimmedString(entry.title) ?? trimmedString(entry.description)
          ? { title: (trimmedString(entry.title) ?? trimmedString(entry.description))! }
          : {}),
        ...(pickPrompt(entry) ? { prompt: pickPrompt(entry)! } : {}),
        status,
        steps: stepsInfo.steps,
        ...(stepsInfo.truncated ? { stepsTruncated: true } : {}),
        ...(result ? { result } : {}),
        ...(trimmedString(entry.incompleteReason) ? { incompleteReason: trimmedString(entry.incompleteReason)! } : {}),
      });
      knownChildren.set(id, merged);
      results.push(merged);
    }
    return results;
  }

  const nativeSessionId = pickNativeSessionId(source, asRecord(source.output), meta);
  const rawChildId =
    wireId(source.childId) ??
    wireId(source.subagentId) ??
    wireId(source.agentId) ??
    nativeSessionId ??
    wireId(source.id);
  if (!rawChildId) return [];

  const stepsInfo = parseReportedSteps(source.steps ?? asRecord(source.output).steps);
  const stepText = trimmedString(source.step);
  const extraSteps: ExternalAgentChildStep[] = stepText
    ? [{ id: `step-${(knownChildren.get(rawChildId)?.steps.length ?? 0) + 1}`, title: stepText, status: stepStatusOf(source.stepStatus) }]
    : [];
  const status = childStatusOf(source.status, "in_progress");
  const explicitContent = source.content ? [contentBlockText(source.content)].filter(Boolean) : [];
  const result =
    status === "completed" || status === "failed"
      ? pickExplicitResult(source.output ?? source.result, explicitContent)
      : undefined;
  const owner = [...knownChildren.values()].find((child) => child.rawChildId === rawChildId || child.nativeSessionId === nativeSessionId && nativeSessionId !== undefined);
  const id = owner?.id ?? rawChildId;
  const merged = mergeChildState(knownChildren.get(id), {
    id,
    rawChildId,
    sourceKind: nativeSessionId ? "native_child_session" : "task_tool",
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(wireId(source.parentToolCallId) ? { parentToolCallId: wireId(source.parentToolCallId)! } : {}),
    ...(pickRole(source, meta) ? { role: pickRole(source, meta)! } : {}),
    ...(trimmedString(source.title) ?? trimmedString(source.description)
      ? { title: (trimmedString(source.title) ?? trimmedString(source.description))! }
      : {}),
    ...(pickPrompt(source, meta) ? { prompt: pickPrompt(source, meta)! } : {}),
    status,
    steps: [...stepsInfo.steps, ...extraSteps],
    ...(stepsInfo.truncated ? { stepsTruncated: true } : {}),
    ...(result ? { result } : {}),
    ...(trimmedString(source.incompleteReason) ? { incompleteReason: trimmedString(source.incompleteReason)! } : {}),
  });
  knownChildren.set(id, merged);
  return [merged];
}

/** Extracts child task, native child session, batch, or nested child-step updates from a merged ACP tool call. */
export function extractToolCallChildUpdates(
  toolCall: ExternalAgentToolCallState,
  rawUpdate: Record<string, unknown>,
  knownChildren: Map<string, ExternalAgentChildState>,
): ExternalAgentChildState[] | null {
  const input = asRecord(toolCall.rawInput);
  const output = asRecord(toolCall.rawOutput);
  const meta = toolCall.meta;

  // 1. Nested tool call belonging to an already-reported parent child task or child session.
  const parentRef =
    wireId(rawUpdate.parentToolCallId) ??
    wireId(meta?.parentToolCallId) ??
    wireId(meta?.childId) ??
    wireId(meta?.childSessionId);
  if (parentRef && parentRef !== toolCall.id) {
    const owner =
      knownChildren.get(parentRef) ??
      [...knownChildren.values()].find((c) => c.rawChildId === parentRef || c.nativeSessionId === parentRef);
    if (owner) {
      const detail = toolCall.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text.trim())
        .filter(Boolean)
        .join("\n");
      const step: ExternalAgentChildStep = {
        id: toolCall.id,
        title: toolCall.title,
        status: stepStatusOf(toolCall.status),
        ...(detail ? { detail } : {}),
      };
      const updated = mergeChildState(owner, {
        ...owner,
        status: owner.status === "pending" ? "in_progress" : owner.status,
        steps: [step],
      });
      knownChildren.set(owner.id, updated);
      return [updated];
    }
  }

  if (!isTaskLikeToolCall(toolCall)) return null;

  // 2. Batch child tasks reported inside one launch tool call.
  const batchEntries = findBatchEntries(input, output, meta);
  if (batchEntries) {
    const validEntries = batchEntries.filter(isObjectRecord);
    if (validEntries.length === 0) return [];
    const results: ExternalAgentChildState[] = [];
    const outputResults = Array.isArray(output.results) ? output.results : undefined;
    for (let index = 0; index < validEntries.length; index += 1) {
      const entry = validEntries[index]!;
      const rawChildId = wireId(entry.childId) ?? wireId(entry.id) ??
        wireId(entry.agentId) ?? wireId(entry.childSessionId);
      if (!rawChildId) continue;
      // Result order is not identity: require an exact provider child ID.
      const matches = (outputResults ?? []).filter(isObjectRecord).filter((result) =>
        (wireId(result.childId) ?? wireId(result.id) ?? wireId(result.agentId)) === rawChildId);
      const entryOutput = matches.length === 1 ? matches[0]! : {};
      const id = rawChildId;
      const status = childStatusOf(entryOutput.status ?? entry.status, "in_progress");
      const stepsInfo = parseReportedSteps(entryOutput.steps ?? entry.steps);
      const result =
        status === "completed" || status === "failed"
          ? pickExplicitResult(Object.keys(entryOutput).length > 0 ? entryOutput : entry.result ?? entry.output, [])
          : undefined;
      const nativeSessionId = pickNativeSessionId(entry, entryOutput);
      const merged = mergeChildState(knownChildren.get(id), {
        id,
        rawChildId,
        sourceKind: "batch",
        parentToolCallId: toolCall.id,
        batchId: toolCall.id,
        batchIndex: index,
        batchSize: validEntries.length,
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(pickRole(entry) ? { role: pickRole(entry)! } : {}),
        ...(trimmedString(entry.title) ?? trimmedString(entry.description)
          ? { title: (trimmedString(entry.title) ?? trimmedString(entry.description))! }
          : {}),
        ...(pickPrompt(entry) ? { prompt: pickPrompt(entry)! } : {}),
        status,
        steps: stepsInfo.steps,
        ...(stepsInfo.truncated ? { stepsTruncated: true } : {}),
        ...(result ? { result } : {}),
        ...(trimmedString(entryOutput.incompleteReason ?? entry.incompleteReason)
          ? { incompleteReason: trimmedString(entryOutput.incompleteReason ?? entry.incompleteReason)! }
          : {}),
      });
      knownChildren.set(id, merged);
      results.push(merged);
    }
    return results;
  }

  // 3. Single task tool call or native child session tool call.
  const subagentMeta = isObjectRecord(meta?.subagent) ? meta.subagent : undefined;
  const combinedInput = subagentMeta ? { ...subagentMeta, ...input } : input;
  const nativeSessionId = pickNativeSessionId(combinedInput, output, meta);
  const rawChildId =
    wireId(output.agentId) ??
    wireId(output.childId) ??
    wireId(combinedInput.childId) ??
    wireId(combinedInput.agentId) ??
    nativeSessionId ??
    toolCall.id;
  const status = childStatusOf(output.status ?? subagentMeta?.status, childStatusOf(toolCall.status, "pending"));
  const stepsInfo = parseReportedSteps(output.steps ?? combinedInput.steps ?? meta?.steps);
  const contentTexts = toolCall.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text);
  const progressSteps: ExternalAgentChildStep[] =
    status === "in_progress" && stepsInfo.steps.length === 0 && contentTexts.length > 0
      ? contentTexts
          .map((t) => t.trim())
          .filter(Boolean)
          .map((t, idx) => ({ id: `${toolCall.id}:progress-${idx + 1}`, title: t, status: "running" as const }))
      : [];
  const result =
    status === "completed" || status === "failed"
      ? pickExplicitResult(rawUpdate.rawOutput, Array.isArray(rawUpdate.content) ? contentTexts : [])
      : undefined;
  const customTitle =
    trimmedString(combinedInput.description) ??
    (TASK_TOOL_NAMES.has(toolCall.title.trim().toLowerCase()) ? undefined : toolCall.title.trim());

  const merged = mergeChildState(knownChildren.get(toolCall.id), {
    id: toolCall.id,
    rawChildId,
    sourceKind: nativeSessionId ? "native_child_session" : "task_tool",
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(pickRole(combinedInput, meta) ? { role: pickRole(combinedInput, meta)! } : {}),
    ...(customTitle ? { title: customTitle } : {}),
    ...(pickPrompt(combinedInput, meta) ? { prompt: pickPrompt(combinedInput, meta)! } : {}),
    status,
    steps: [...stepsInfo.steps, ...progressSteps],
    ...(stepsInfo.truncated ? { stepsTruncated: true } : {}),
    ...(result ? { result } : {}),
    ...(trimmedString(output.incompleteReason ?? subagentMeta?.incompleteReason)
      ? { incompleteReason: trimmedString(output.incompleteReason ?? subagentMeta?.incompleteReason)! }
      : {}),
  });
  knownChildren.set(toolCall.id, merged);
  return [merged];
}

/** Opaque protocol IDs are never normalized or derived from display text. */
function wireId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
