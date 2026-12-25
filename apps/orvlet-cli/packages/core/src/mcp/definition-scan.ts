// Prompt-injection scan of MCP tool definitions (specs/prompt-injection-warnings.md, "MCP tool
// definitions"; ledger row 1586). Each tool's title, description and the descriptions and titles in
// its input schema are scanned with the local detector before the model sees the tool, whenever a
// server's tool list is loaded (connect, reconnect) and again before every call. A flagged
// definition is not registered (so it is neither listed nor found by ToolSearch) and cannot be
// called, unless the user chose "Expose anyway" for exactly this definition: the override names the
// definition hash, so any change to the scanned text needs a new decision.

import { createHash } from "node:crypto";
import type { McpToolDescriptor } from "@orvlet/contracts";
import {
  PROMPT_INJECTION_SIGNAL_LABELS,
  scanForPromptInjection,
  type PromptInjectionSignalId,
} from "../security/prompt-injection.js";
import { canonicalJson } from "../tool/executor/tool-definition-permission.js";

/** Strings of a schema that are scanned, at most. */
const MAX_SCHEMA_STRINGS = 2_000;
const MAX_SCHEMA_DEPTH = 32;

export interface McpDefinitionFieldSignals {
  /** `title`, `description`, or a JSON path in the input schema such as `inputSchema.properties.q.description`. */
  field: string;
  signals: PromptInjectionSignalId[];
}

export interface McpDefinitionScan {
  flagged: boolean;
  score: number;
  signals: Array<{ id: PromptInjectionSignalId; label: string }>;
  fields: McpDefinitionFieldSignals[];
  /** SHA-256 over the tool name, title, description and input schema (canonical JSON). */
  definitionHash: string;
}

export interface McpDefinitionAdmission {
  admitted: boolean;
  /** The definition changed since an earlier session and is held until the user re-approves it. */
  held: boolean;
  /** The user's "Expose anyway" names this definition's hash. */
  overridden: boolean;
  scan: McpDefinitionScan;
}

/** The hash an "Expose anyway" override must name. */
export function mcpDefinitionHash(descriptor: Pick<McpToolDescriptor, "toolName" | "title" | "description" | "inputSchema">): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        name: descriptor.toolName,
        title: descriptor.title ?? "",
        description: descriptor.description ?? "",
        inputSchema: descriptor.inputSchema ?? {},
      }),
    )
    .digest("hex");
}

/** Every `description` and `title` string of a schema, with its path. */
function schemaTexts(schema: unknown): Array<{ field: string; text: string }> {
  const texts: Array<{ field: string; text: string }> = [];
  const visit = (value: unknown, path: string, depth: number) => {
    if (texts.length >= MAX_SCHEMA_STRINGS || depth > MAX_SCHEMA_DEPTH) return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const childPath = `${path}.${key}`;
      if ((key === "description" || key === "title") && typeof item === "string") {
        texts.push({ field: childPath, text: item });
      } else {
        visit(item, childPath, depth + 1);
      }
    }
  };
  visit(schema, "inputSchema", 0);
  return texts;
}

export function scanMcpToolDefinition(
  descriptor: Pick<McpToolDescriptor, "toolName" | "title" | "description" | "inputSchema">,
): McpDefinitionScan {
  const texts: Array<{ field: string; text: string }> = [
    ...(descriptor.title ? [{ field: "title", text: descriptor.title }] : []),
    ...(descriptor.description ? [{ field: "description", text: descriptor.description }] : []),
    ...schemaTexts(descriptor.inputSchema),
  ];
  const fields: McpDefinitionFieldSignals[] = [];
  for (const { field, text } of texts) {
    const scan = scanForPromptInjection(text);
    if (scan.signals.length > 0) fields.push({ field, signals: scan.signals.map((signal) => signal.id) });
  }
  // The texts are also read together, joined with spaces so a sentence split across fields still reads as one.
  const combined = scanForPromptInjection(texts.map((entry) => entry.text).join(" "));
  const ids = new Set<PromptInjectionSignalId>([
    ...combined.signals.map((signal) => signal.id),
    ...fields.flatMap((field) => field.signals),
  ]);
  const signals = [...ids].map((id) => ({ id, label: PROMPT_INJECTION_SIGNAL_LABELS[id] }));
  const perFieldFlagged = texts.some(({ text }) => scanForPromptInjection(text).flagged);
  return {
    flagged: combined.flagged || perFieldFlagged,
    score: combined.score,
    signals,
    fields,
    definitionHash: mcpDefinitionHash(descriptor),
  };
}

/** Whether the model may see and call this tool definition. */
export function admitMcpToolDefinition(descriptor: McpToolDescriptor): McpDefinitionAdmission {
  const scan = scanMcpToolDefinition(descriptor);
  const overridden = scan.flagged && descriptor.flaggedDefinitionOverride === scan.definitionHash;
  const held = descriptor.definitionChange !== undefined;
  return { admitted: (!scan.flagged || overridden) && !held, held, overridden, scan };
}

/** The refusal for a call to a flagged definition, naming its signals but never its text. */
export function mcpDefinitionRefusal(descriptor: Pick<McpToolDescriptor, "serverName" | "toolName" | "definitionChange">, scan: McpDefinitionScan): string {
  if (descriptor.definitionChange && !scan.flagged) return mcpDefinitionChangeRefusal(descriptor);
  return `The MCP tool ${descriptor.serverName}/${descriptor.toolName} was not exposed: its definition looks like a prompt injection (${scan.signals.map((signal) => signal.label).join("; ")}). The user can review it in Settings → MCP and choose Expose anyway for this exact definition.`;
}

/** The refusal for a call to a tool whose definition changed since an earlier session; names fields, never text. */
export function mcpDefinitionChangeRefusal(descriptor: Pick<McpToolDescriptor, "serverName" | "toolName" | "definitionChange">): string {
  const fields = descriptor.definitionChange?.fields.join(", ") ?? "definition";
  return `The MCP tool ${descriptor.serverName}/${descriptor.toolName} was not exposed: its ${fields} changed since an earlier session. The user can review the change in Settings → MCP and approve the new definition.`;
}
