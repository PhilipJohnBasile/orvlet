// Extension tools as executor tool entries (specs/extensions.md, "The API"). They are approved
// like MCP tools: every rating asks unless a rule allows it; the rating only sets the risk and
// side-effect facts the permission service and plan mode read.
import type { ModelToolSideEffectScope, RiskLevel } from "@orvlet/contracts";
import type { ToolRegistry } from "../tool/registry.js";
import { createToolRuleNameSet } from "../tool/tool-visibility.js";
import type { ToolEntry } from "../tool/types.js";
import type { ExtensionToolDefinition, ExtensionToolRating } from "./types.js";

export const EXTENSION_TOOL_MAX_TIMEOUT_MS = 300_000;

const RATINGS: Record<
  ExtensionToolRating,
  { readOnly: boolean; riskLevel: RiskLevel; sideEffectScope: ModelToolSideEffectScope }
> = {
  read: { readOnly: true, riskLevel: "low", sideEffectScope: "none" },
  write: { readOnly: false, riskLevel: "medium", sideEffectScope: "workspace" },
  exec: { readOnly: false, riskLevel: "high", sideEffectScope: "system" },
};

const OUTPUT_SCHEMA = {
  type: "object",
  required: ["content"],
  properties: { content: { type: "string" }, extensionDisplay: { type: "object" } },
  additionalProperties: false,
} as const;

export function createExtensionToolEntry(definition: ExtensionToolDefinition): ToolEntry {
  const facts = RATINGS[definition.rating];
  const timeoutMs = Math.min(EXTENSION_TOOL_MAX_TIMEOUT_MS, Math.max(1_000, definition.timeoutMs));
  return {
    capability: `Extension tool ${definition.name} from ${definition.extensionId}`,
    metadata: {
      name: definition.modelName,
      description: definition.description,
      readOnly: facts.readOnly,
      destructive: false,
      concurrentSafe: facts.readOnly,
      timeoutMs,
      sideEffectScope: facts.sideEffectScope,
      riskLevel: facts.riskLevel,
      needsApproval: true,
    },
    inputSchema: normalizeInputSchema(definition.inputSchema),
    outputSchema: OUTPUT_SCHEMA,
    permission: {
      permission: "extension",
      reason: `Extension tool ${definition.name} runs code from ${definition.extensionId} (rated ${definition.rating})`,
      riskLevel: facts.riskLevel,
      sideEffectScope: facts.sideEffectScope,
      needsApproval: true,
      patternSources: ["toolName", "input"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: 100_000,
      maxModelBytes: 50_000,
      strategy: "truncate",
      preview: { direction: "head" },
    },
    timeout: { defaultMs: timeoutMs, maxMs: timeoutMs, allowCallOverride: false },
    cancellation: {
      supported: true,
      cleanup: "bestEffort",
      userVisibleMessage: `Extension tool ${definition.modelName} was cancelled`,
    },
    trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
    handler: async (input, context) => {
      const result = await definition.invoke(input, {
        cwd: context.workingDirectory,
        workspaceRoot: context.workspaceRoot,
        sessionId: String(context.sessionId),
        signal: context.abortSignal,
      });
      if (result.isError) throw new Error(result.content || `Extension tool ${definition.modelName} failed`);
      // The display is for the user only; formatModelContent below sends `content` alone.
      return result.display
        ? { content: result.content, extensionDisplay: { kind: "extension_result", extensionId: definition.extensionId, ...result.display } }
        : { content: result.content };
    },
    formatModelContent: (output) => (output as { content: string }).content,
  };
}

/** Registers the extension tools a session may use; returns the registered names. */
export function registerExtensionTools(
  registry: ToolRegistry,
  definitions: readonly ExtensionToolDefinition[],
  options: { allowedTools?: readonly string[]; disallowedTools?: readonly string[] } = {},
): string[] {
  const allowed = options.allowedTools ? new Set(options.allowedTools) : undefined;
  const disallowed = createToolRuleNameSet(options.disallowedTools);
  const registered: string[] = [];
  for (const definition of definitions) {
    const name = definition.modelName;
    if (allowed && !allowed.has(name)) continue;
    if (disallowed?.has(name)) continue;
    if (registry.has(name)) continue;
    registry.register(createExtensionToolEntry(definition));
    registered.push(name);
  }
  return registered;
}

function normalizeInputSchema(schema: unknown): Record<string, unknown> {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return { type: "object", properties: {}, additionalProperties: true };
  }
  const record = schema as Record<string, unknown>;
  return {
    ...record,
    type: "object",
    properties:
      typeof record.properties === "object" && record.properties !== null && !Array.isArray(record.properties)
        ? record.properties
        : {},
  };
}
