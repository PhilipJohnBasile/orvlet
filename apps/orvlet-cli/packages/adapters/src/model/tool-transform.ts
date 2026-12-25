// ============================================================
// Vercel AI SDK tool transforms
// ============================================================

import { HOSTED_TOOL_LOGICAL_NAME, openAiHostedTool } from "./responses-hosted-tools.js";
import { anthropic } from "@ai-sdk/anthropic";
import { jsonSchema, tool, type ToolSet } from "ai";
import { ModelErrorCode, type JsonSchema, type ModelToolContract } from "@orvlet/contracts";
import { AiSdkModelAdapterError } from "./errors.js";
import { isAnthropicFirstPartyModelId, toStrictToolSchema } from "./strict-tool-schema.js";
import type { ModelToolWirePlan } from "@orvlet/provider";
import { nativeWireTool } from "./native-tool-wire.js";

export interface AiSdkToolTransformOptions {
  requiresMfjsToolSchema?: boolean;
  supportsNativeWebSearch?: boolean;
  providerKind?: "openai" | "anthropic" | "openai-compatible" | "gateway" | "custom";

  /** The model id of this request; only the first party determines strict qualification, and when it is absent, strict is not enabled. */
  modelId?: string;

  /** Native or grammar forms of ApplyPatch and Bash (specs/model-capability-lifecycle.md "Tools on the wire"). */
  toolWire?: ModelToolWirePlan;
}

export function toAiSdkTools(
  tools?: ModelToolContract[],
  options: AiSdkToolTransformOptions = {},
): ToolSet | undefined {
  if (!tools || tools.length === 0) {
    return undefined;
  }

  const entries = tools.flatMap((contract): [string, ToolSet[string]][] => {
    if (contract.providerNative) {
      const providerTool = toAiSdkProviderNativeTool(contract, options);
      return providerTool ? [[contract.name, providerTool]] : [];
    }
    const wireTool = options.providerKind === "openai" ? nativeWireTool(contract.name, contract.description ?? "", options.toolWire) : undefined;
    if (wireTool) return [wireTool];

    const strictSchema = resolveStrictToolSchema(contract, options);
    const baseTool = {
      description: contract.description,
      inputSchema: jsonSchema<unknown>(
        normalizeToolInputSchema(
          contract.name,
          strictSchema ?? (contract.inputSchema as JsonSchema),
          options,
        ),
      ),
      ...(strictSchema === undefined ? {} : { strict: true }),
      needsApproval: contract.needsApproval,
      ...providerOptionsForClientTool(options, contract.deferLoading === true),
    };

    if (!contract.execute) {
      return [[contract.name, tool<unknown, never>(baseTool)]];
    }

    return [
      [
        contract.name,
        tool<unknown, unknown>({
          ...baseTool,
          execute: async (input, options) =>
            contract.execute?.(input, {
              toolCallId: options.toolCallId,
              abortSignal: options.abortSignal,
              metadata: {
                readOnly: contract.readOnly,
                destructive: contract.destructive,
                concurrentSafe: contract.concurrentSafe,
                requiresUserInteraction: contract.requiresUserInteraction,
                sideEffectScope: contract.sideEffectScope,
                maxOutputBytes: contract.maxOutputBytes,
                timeoutMs: contract.timeoutMs,
                experimentalContext: options.experimental_context,
              },
            }),
        }),
      ],
    ];
  });

  return entries.length > 0 ? (Object.fromEntries(entries) as ToolSet) : undefined;
}

/**
 * Declared strict by contract: when the provider capability matches, the model is first-party qualified, and schema is expressed, return strict schema;
 * if no condition is met, return undefined and callers keep sending schema, avoiding compatibility that accepts unexpected fields or invalid shapes.
 */
function resolveStrictToolSchema(
  contract: ModelToolContract,
  options: AiSdkToolTransformOptions,
): JsonSchema | undefined {
  if (contract.strict !== true) return undefined;
  if (options.providerKind !== "anthropic") return undefined;
  if (!isAnthropicFirstPartyModelId(options.modelId)) return undefined;
  return toStrictToolSchema(contract.inputSchema as JsonSchema);
}

function normalizeToolInputSchema(
  toolName: string,
  schema: JsonSchema,
  options: AiSdkToolTransformOptions,
): JsonSchema {
  let normalized = options.requiresMfjsToolSchema
    ? hoistLocalJsonSchemaRefsToDefs(toolName, schema)
    : schema;
  if (options.providerKind === "openai-compatible") {
    normalized = relaxOpenAiCompatibleToolSchema(normalized);
  }
  return normalized;
}

/**
 * Relaxes OpenAI-compatible / XGrammar / Outlines tool schemas (`specs/qwen-execution-hardening.md`):
 * - removes `additionalProperties: false` on object nodes with optional properties so strict
 *   grammar converters do not reject valid calls or force optional keys into `required`;
 * - adds `additionalProperties: true` on open `{ type: "object" }` nodes lacking `properties`.
 */
export function relaxOpenAiCompatibleToolSchema(schema: JsonSchema): JsonSchema {
  return relaxSchemaNode(schema) as JsonSchema;
}

function relaxSchemaNode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(relaxSchemaNode);
  const record = asPlainRecord(value);
  if (!record) return value;

  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    next[key] =
      key === "properties" || key === "$defs" || key === "definitions"
        ? mapPlainRecordValues(child, relaxSchemaNode)
        : relaxSchemaNode(child);
  }

  if (next.type === "object") {
    const props = asPlainRecord(next.properties);
    if (!props) {
      if (next.additionalProperties === undefined) {
        next.additionalProperties = true;
      }
    } else if (next.additionalProperties === false) {
      const required = new Set(Array.isArray(next.required) ? next.required : []);
      const hasOptionalProperty = Object.keys(props).some((propKey) => !required.has(propKey));
      if (hasOptionalProperty) {
        delete next.additionalProperties;
      }
    }
  }
  return next;
}

function mapPlainRecordValues(
  value: unknown,
  mapper: (entry: unknown) => unknown,
): unknown {
  const record = asPlainRecord(value);
  if (!record) return mapper(value);
  return Object.fromEntries(
    Object.entries(record).map(([key, child]) => [key, mapper(child)]),
  );
}

function hoistLocalJsonSchemaRefsToDefs(toolName: string, schema: JsonSchema): JsonSchema {
  const refs = new Set<string>();
  collectNonDefsLocalRefs(schema, refs);
  const unresolvedRef = [...refs].find((ref) => resolveLocalJsonPointer(schema, ref) === undefined);
  if (unresolvedRef) {
    throw new AiSdkModelAdapterError(
      ModelErrorCode.InvalidModelRequest,
      `Tool ${toolName} contains an unresolvable local schema reference ${unresolvedRef}`,
      { context: { toolName, ref: unresolvedRef } },
    );
  }
  if (refs.size === 0) {
    return schema;
  }

  const existingDefs = asPlainRecord(schema.$defs) ?? {};
  const usedDefKeys = new Set(Object.keys(existingDefs));
  const defKeyByRef = new Map<string, string>();
  let nextDefIndex = 0;
  for (const ref of refs) {
    let defKey = `orvlet_ref_${nextDefIndex}`;
    while (usedDefKeys.has(defKey)) {
      nextDefIndex += 1;
      defKey = `orvlet_ref_${nextDefIndex}`;
    }
    nextDefIndex += 1;
    usedDefKeys.add(defKey);
    defKeyByRef.set(ref, defKey);
  }

  const rewrittenRoot = rewriteJsonSchemaRefs(schema, defKeyByRef) as JsonSchema;
  const rewrittenDefs = asPlainRecord(rewrittenRoot.$defs) ?? {};
  const hoistedDefs: Record<string, unknown> = {};
  for (const [ref, defKey] of defKeyByRef) {
    hoistedDefs[defKey] = rewriteJsonSchemaRefs(resolveLocalJsonPointer(schema, ref), defKeyByRef);
  }

  // MCP schema will be reused #/properties/..., but K3 Only accepted #/$defs/....
  // Copy the reference target and rewrite the reference, not modifying the original tool contract, It does not affect other models.
  return {
    ...rewrittenRoot,
    $defs: {
      ...rewrittenDefs,
      ...hoistedDefs,
    },
  };
}

function collectNonDefsLocalRefs(value: unknown, refs: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectNonDefsLocalRefs(item, refs);
    }
    return;
  }
  const record = asPlainRecord(value);
  if (!record) return;
  if (
    typeof record.$ref === "string" &&
    record.$ref.startsWith("#/") &&
    !record.$ref.startsWith("#/$defs/")
  ) {
    refs.add(record.$ref);
  }
  for (const child of Object.values(record)) {
    collectNonDefsLocalRefs(child, refs);
  }
}

function resolveLocalJsonPointer(root: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let current = root;
  try {
    for (const encodedSegment of ref.slice(2).split("/")) {
      const segment = decodeURIComponent(encodedSegment)
        .replaceAll("~1", "/")
        .replaceAll("~0", "~");
      if (Array.isArray(current)) {
        if (!/^\d+$/u.test(segment)) return undefined;
        current = current[Number(segment)];
        continue;
      }
      const record = asPlainRecord(current);
      if (!record || !Object.prototype.hasOwnProperty.call(record, segment)) {
        return undefined;
      }
      current = record[segment];
    }
  } catch {
    return undefined;
  }
  return current;
}

function rewriteJsonSchemaRefs(value: unknown, defKeyByRef: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteJsonSchemaRefs(item, defKeyByRef));
  }
  const record = asPlainRecord(value);
  if (!record) return value;
  return Object.fromEntries(
    Object.entries(record).map(([key, child]) => {
      if (key === "$ref" && typeof child === "string") {
        const defKey = defKeyByRef.get(child);
        if (defKey) {
          return [key, `#/$defs/${defKey}`];
        }
      }
      return [key, rewriteJsonSchemaRefs(child, defKeyByRef)];
    }),
  );
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function providerOptionsForClientTool(options: AiSdkToolTransformOptions, deferLoading = false): {
  providerOptions?: Record<string, Record<string, boolean>>;
} {
  if (options.providerKind !== "anthropic") {
    return {};
  }

  // AI SDK enables Anthropic fine-grained tool input streaming by default
  // and serializes eager_input_streaming on every function tool. Several
  // Anthropic-compatible gateways reject that extra tool field, so Orvlet opts out
  // at the provider-option boundary unless a future capability contract enables it.
  return {
    providerOptions: {
      anthropic: {
        eagerInputStreaming: false,
        // Withheld until a tool_addition activates it (specs/anthropic-5x-compatibility.md "Deferred tools").
        ...(deferLoading ? { deferLoading: true } : {}),
      },
    },
  };
}

function toAiSdkProviderNativeTool(
  contract: ModelToolContract,
  options: AiSdkToolTransformOptions,
): ToolSet[string] | undefined {
  // Hosted Responses tools (specs/openai-responses-hosted-tools.md): only on the Responses API.
  if (contract.providerNative?.logicalName === HOSTED_TOOL_LOGICAL_NAME) {
    if (options.providerKind !== "openai") {
      throw new AiSdkModelAdapterError(
        ModelErrorCode.InvalidModelRequest,
        "Hosted tools are available only on an OpenAI Responses provider",
      );
    }
    return openAiHostedTool(contract.providerNative.args ?? {});
  }
  if (contract.providerNative?.logicalName !== "WebSearch") {
    return undefined;
  }

  const args = contract.providerNative.args ?? {};
  const maxUses = numberArg(args.maxUses) ?? 8;
  const allowedDomains = stringArrayArg(args.allowedDomains);
  const blockedDomains = stringArrayArg(args.blockedDomains);

  switch (options.providerKind) {
    case "anthropic":
      if (!options.supportsNativeWebSearch) {
        throw new AiSdkModelAdapterError(
          ModelErrorCode.InvalidModelRequest,
          "Effective Model Config does not support provider-native WebSearch",
        );
      }
      return anthropic.tools.webSearch_20260209({
        maxUses,
        allowedDomains,
        blockedDomains,
      }) as ToolSet[string];

    default:
      throw new AiSdkModelAdapterError(
        ModelErrorCode.InvalidModelRequest,
        `Provider API kind ${options.providerKind ?? "unknown"} does not encode provider-native WebSearch`,
      );
  }
}

function numberArg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArrayArg(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value.filter((item): item is string => typeof item === "string");
  return values.length > 0 ? values : undefined;
}
