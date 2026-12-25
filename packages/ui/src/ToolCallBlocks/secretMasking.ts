import { maskSecretsForDisplay } from "@orvlet/shared/secret-display-mask";
import type { TaskChatToolCallTreeNode } from "@/lib/toolCallTree.js";

const TOOL_CALL_IDENTITY_FIELDS = new Set([
  "kind",
  "parentToolUseId",
  "startedAt",
  "status",
  "toolId",
  "toolName",
]);

export interface ToolCallDisplaySecretProjection {
  node: TaskChatToolCallTreeNode;
  maskedCount: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Builds a display-only copy of one tool card. The source node and its child nodes remain untouched;
 * nested cards create their own projections so each one has an independent reveal control.
 */
export function projectToolCallNodeForDisplay(
  source: TaskChatToolCallTreeNode,
): ToolCallDisplaySecretProjection {
  const mappedObjects = new WeakMap<object, unknown>();
  const maskedStrings = new Map<string, number>();
  const sensitiveContexts = new Map<string, string>();

  // Both passes need the same detector results. Keep them local to this one row.
  const detections = new Map<string, ReturnType<typeof maskSecretsForDisplay>>();
  function detect(text: string) {
    const cached = detections.get(text);
    if (cached) return cached;
    const result = maskSecretsForDisplay(text);
    detections.set(text, result);
    return result;
  }

  const contextualProjection = (key: string, value: string) => {
    const prefix = `${key}=`;
    const result = detect(`${prefix}${value}`);
    return result.masked > 0 ? { ...result, text: result.text.slice(prefix.length) } : undefined;
  };

  const collectSensitiveStrings = (
    value: unknown,
    keys: readonly string[],
    visited: WeakSet<object>,
    rootToolCall = false,
  ): void => {
    if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
      const text = String(value);
      if (detect(text).masked > 0) return;
      for (const key of [...keys].reverse()) {
        if (contextualProjection(key, text)) {
          sensitiveContexts.set(text, key);
          return;
        }
      }
      return;
    }
    if (typeof value !== "object" || value === null || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const child of value) collectSensitiveStrings(child, keys, visited);
      return;
    }
    if (!isPlainRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (rootToolCall && TOOL_CALL_IDENTITY_FIELDS.has(key)) continue;
      collectSensitiveStrings(child, [...keys, key], visited);
    }
  };

  collectSensitiveStrings(source.toolCall, [], new WeakSet<object>(), true);

  const project = (
    value: unknown,
    keys: readonly string[] = [],
    preserveToolIdentity = false,
  ): unknown => {
    if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
      const text = String(value);
      let result = detect(text);
      if (result.masked === 0) {
        for (const key of [...keys].reverse()) {
          const contextual = contextualProjection(key, text);
          if (contextual) {
            result = contextual;
            break;
          }
        }
      }
      if (result.masked === 0 && typeof value === "string") {
        const knownContext = sensitiveContexts.get(text);
        if (knownContext) result = contextualProjection(knownContext, text) ?? result;
      }
      if (result.masked > 0) maskedStrings.set(text, result.masked);
      return result.masked > 0 ? result.text : value;
    }
    if (typeof value !== "object" || value === null) return value;

    const previous = mappedObjects.get(value);
    if (previous !== undefined) return previous;

    if (Array.isArray(value)) {
      const projected: unknown[] = [];
      mappedObjects.set(value, projected);
      projected.push(...value.map((child) => project(child, keys)));
      return projected;
    }
    if (!isPlainRecord(value)) return value;

    const projected = Object.create(Object.getPrototypeOf(value)) as Record<string, unknown>;
    mappedObjects.set(value, projected);
    for (const [key, child] of Object.entries(value)) {
      projected[key] =
        preserveToolIdentity && TOOL_CALL_IDENTITY_FIELDS.has(key)
          ? child
          : project(child, [...keys, key]);
    }
    return projected;
  };

  const node = { ...source, toolCall: project(source.toolCall, [], true) as typeof source.toolCall };
  const maskedCount = [...maskedStrings.values()].reduce((total, count) => total + count, 0);
  return { node, maskedCount };
}
