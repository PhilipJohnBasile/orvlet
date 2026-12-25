// ============================================================
// LSP tools: diagnostics, definition, references, hover, symbols, rename, code actions (specs/lsp.md)
// ============================================================

import {
  LSP_CODE_ACTIONS_TOOL_NAME,
  LSP_DEFINITION_TOOL_NAME,
  LSP_DIAGNOSTICS_TOOL_NAME,
  LSP_HOVER_TOOL_NAME,
  LSP_REFERENCES_TOOL_NAME,
  LSP_RENAME_TOOL_NAME,
  LSP_SYMBOLS_TOOL_NAME,
  LspCodeActionsInputJsonSchema,
  LspCodeActionsInputSchema,
  LspDefinitionInputJsonSchema,
  LspDefinitionInputSchema,
  LspDiagnosticsInputJsonSchema,
  LspDiagnosticsInputSchema,
  LspHoverInputJsonSchema,
  LspHoverInputSchema,
  LspReferencesInputJsonSchema,
  LspReferencesInputSchema,
  LspRenameInputJsonSchema,
  LspRenameInputSchema,
  LspSymbolsInputJsonSchema,
  LspSymbolsInputSchema,
  LspToolOutputJsonSchema,
  LspToolOutputSchema,
  type JsonSchema,
  type LspPositionRequest,
  type LspResult,
  type LspToolOutput,
  type LspToolPort,
  type LspWorkspaceRef,
} from "@orvlet/contracts";
import { resolveWorkspacePath } from "../path-policy.js";
import type { ToolEntry, ToolExecutionContext, ToolInputValidationResult } from "../types.js";
import {
  capText,
  countBySeverity,
  displayPath,
  filterBySeverity,
  formatCodeActions,
  formatDiagnostic,
  formatLocations,
  formatRenamePlan,
  formatSymbols,
  sortDiagnostics,
  LSP_MAX_TEXT_BYTES,
} from "./lsp-format.js";

const POSITION_HELP =
  "Give a 1-based `line` and either the `symbol` text on that line (preferred) or a 1-based `character`.";
const LSP_TIMEOUT_MS = 30_000;
const POSITION_MISSING_CODE = 1;

interface LspToolSpec {
  name: string;
  description: string;
  capability: string;
  inputSchema: JsonSchema;
  runtimeInputSchema: { parse(input: unknown): unknown };
  validateInput?: (input: unknown) => ToolInputValidationResult;
  run(input: never, port: LspToolPort, context: ToolExecutionContext): Promise<LspToolOutput>;
}

export function createLspToolEntries(port: LspToolPort): ToolEntry[] {
  return LSP_TOOL_SPECS.map((spec) => toEntry(spec, port));
}

const LSP_TOOL_SPECS: LspToolSpec[] = [
  {
    name: LSP_DIAGNOSTICS_TOOL_NAME,
    capability: "Report compiler and linter diagnostics from the file's language server",
    description:
      "Get errors and warnings from the language server for a file (type errors, unresolved names, lint). Without file_path, lists what running servers already reported for this workspace. Read-only.",
    inputSchema: LspDiagnosticsInputJsonSchema,
    runtimeInputSchema: LspDiagnosticsInputSchema,
    run: async (input: ReturnType<typeof LspDiagnosticsInputSchema.parse>, port, context) => {
      const workspace = workspaceOf(context);
      const result =
        input.file_path === undefined
          ? await port.workspaceDiagnostics(workspace)
          : await port.fileDiagnostics(
              { workspace, filePath: resolveFile(input.file_path, context), timeoutMs: input.timeout_ms ?? 4000 },
              { signal: context.abortSignal },
            );
      return fromResult(result, (report, server) => {
        const filtered = sortDiagnostics(filterBySeverity(report.items, input.min_severity));
        const shown = filtered.slice(0, input.limit ?? 50);
        const subject = input.file_path === undefined ? "this workspace" : displayPath(resolveFile(input.file_path, context), context.workspaceRoot);
        const lines = [`${server}: ${countBySeverity(filtered)} in ${subject}`, ...shown.map((item) => formatDiagnostic(item, context.workspaceRoot))];
        if (shown.length < filtered.length) lines.push(`(showing ${shown.length} of ${filtered.length})`);
        if (!report.complete) {
          lines.push("The server had not reported diagnostics for this file before the wait ended; results may be incomplete.");
        }
        return { text: lines.join("\n"), itemCount: shown.length, truncated: shown.length < filtered.length };
      });
    },
  },
  {
    name: LSP_DEFINITION_TOOL_NAME,
    capability: "Find where a symbol is defined using the file's language server",
    description: `Go to the definition of the symbol at a position, using the language server. ${POSITION_HELP} Read-only.`,
    inputSchema: LspDefinitionInputJsonSchema,
    runtimeInputSchema: LspDefinitionInputSchema,
    validateInput: requirePosition,
    run: async (input: ReturnType<typeof LspDefinitionInputSchema.parse>, port, context) =>
      fromResult(await port.definition(positionRequest(input, context), { signal: context.abortSignal }), (items) => {
        if (items.length === 0) return { text: "No definition found.", itemCount: 0, truncated: false };
        const formatted = formatLocations("Definitions", items, context.workspaceRoot, 50);
        return { ...formatted, itemCount: Math.min(items.length, 50) };
      }),
  },
  {
    name: LSP_REFERENCES_TOOL_NAME,
    capability: "Find references to a symbol using the file's language server",
    description: `Find all references to the symbol at a position, using the language server. ${POSITION_HELP} Read-only.`,
    inputSchema: LspReferencesInputJsonSchema,
    runtimeInputSchema: LspReferencesInputSchema,
    validateInput: requirePosition,
    run: async (input: ReturnType<typeof LspReferencesInputSchema.parse>, port, context) => {
      const request = { ...positionRequest(input, context), includeDeclaration: input.include_declaration ?? true };
      return fromResult(await port.references(request, { signal: context.abortSignal }), (items) => {
        if (items.length === 0) return { text: "No references found.", itemCount: 0, truncated: false };
        const limit = input.limit ?? 100;
        const formatted = formatLocations("References", items, context.workspaceRoot, limit);
        return { ...formatted, itemCount: Math.min(items.length, limit) };
      });
    },
  },
  {
    name: LSP_HOVER_TOOL_NAME,
    capability: "Show type and documentation information for a symbol from the language server",
    description: `Show the type signature and documentation of the symbol at a position, using the language server. ${POSITION_HELP} Read-only.`,
    inputSchema: LspHoverInputJsonSchema,
    runtimeInputSchema: LspHoverInputSchema,
    validateInput: requirePosition,
    run: async (input: ReturnType<typeof LspHoverInputSchema.parse>, port, context) =>
      fromResult(await port.hover(positionRequest(input, context), { signal: context.abortSignal }), (hover) =>
        hover
          ? { text: hover.contents, itemCount: 1, truncated: false }
          : { text: "No hover information at that position.", itemCount: 0, truncated: false },
      ),
  },
  {
    name: LSP_SYMBOLS_TOOL_NAME,
    capability: "List document symbols or search workspace symbols with the language server",
    description:
      "List the symbols (classes, functions, variables…) declared in file_path, or search the workspace for symbols matching `query`. Read-only.",
    inputSchema: LspSymbolsInputJsonSchema,
    runtimeInputSchema: LspSymbolsInputSchema,
    validateInput: (input) =>
      isRecord(input) && input.file_path === undefined && input.query === undefined
        ? { result: false, errorCode: POSITION_MISSING_CODE, message: "Give file_path, query, or both." }
        : { result: true },
    run: async (input: ReturnType<typeof LspSymbolsInputSchema.parse>, port, context) => {
      const workspace = workspaceOf(context);
      const filePath = input.file_path === undefined ? undefined : resolveFile(input.file_path, context);
      const document = input.query === undefined;
      const result = document
        ? await port.documentSymbols({ workspace, filePath: filePath! }, { signal: context.abortSignal })
        : await port.workspaceSymbols(
            { workspace, query: input.query!, ...(filePath === undefined ? {} : { filePath }) },
            { signal: context.abortSignal },
          );
      return fromResult(result, (items) =>
        items.length === 0
          ? { text: "No symbols found.", itemCount: 0, truncated: false }
          : { text: formatSymbols(items, context.workspaceRoot, document), itemCount: items.length, truncated: false },
      );
    },
  },
  {
    name: LSP_RENAME_TOOL_NAME,
    capability: "Compute a symbol rename with the language server as Edit tool calls, without writing files",
    description: `Compute a project-wide rename of the symbol at a position with the language server. It writes nothing: it returns exact Edit tool calls (file_path, old_string, new_string) that you then apply with Edit. ${POSITION_HELP}`,
    inputSchema: LspRenameInputJsonSchema,
    runtimeInputSchema: LspRenameInputSchema,
    validateInput: requirePosition,
    run: async (input: ReturnType<typeof LspRenameInputSchema.parse>, port, context) => {
      const request = { ...positionRequest(input, context), newName: input.new_name };
      return fromResult(await port.rename(request, { signal: context.abortSignal }), (plan) => ({
        text: formatRenamePlan(plan, input.new_name, context.workspaceRoot),
        itemCount: plan.proposals.length,
        truncated: false,
        edits: plan.proposals.map((proposal) => ({
          file_path: displayPath(proposal.path, context.workspaceRoot),
          old_string: proposal.oldString,
          new_string: proposal.newString,
        })),
      }));
    },
  },
  {
    name: LSP_CODE_ACTIONS_TOOL_NAME,
    capability: "List the language server's quick fixes and refactorings, and return one as Edit tool calls, without writing files",
    description: `List the code actions (quick fixes, refactorings, source actions) the language server offers at a position or range, with the file's diagnostics there as context. With \`apply\`, returns that action's changes as exact Edit tool calls (file_path, old_string, new_string) that you then apply with Edit; it never writes. ${POSITION_HELP}`,
    inputSchema: LspCodeActionsInputJsonSchema,
    runtimeInputSchema: LspCodeActionsInputSchema,
    validateInput: requirePosition,
    run: async (input: ReturnType<typeof LspCodeActionsInputSchema.parse>, port, context) => {
      if (!port.codeActions) return { status: "unsupported", text: "Code actions are not available in this runtime.", itemCount: 0, truncated: false };
      const request = {
        ...positionRequest(input, context),
        ...(input.end_line === undefined ? {} : { endLine: input.end_line }),
        ...(input.end_character === undefined ? {} : { endCharacter: input.end_character }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.apply === undefined ? {} : { apply: input.apply }),
      };
      return fromResult(await port.codeActions(request, { signal: context.abortSignal }), (list) => ({
        text: formatCodeActions(list, context.workspaceRoot),
        itemCount: list.actions.length,
        truncated: false,
        ...(list.applied
          ? {
              edits: list.applied.plan.proposals.map((proposal) => ({
                file_path: displayPath(proposal.path, context.workspaceRoot),
                old_string: proposal.oldString,
                new_string: proposal.newString,
              })),
            }
          : {}),
      }));
    },
  },
];

function toEntry(spec: LspToolSpec, port: LspToolPort): ToolEntry {
  return {
    capability: spec.capability,
    metadata: {
      name: spec.name,
      description: spec.description,
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      timeoutMs: LSP_TIMEOUT_MS,
      maxOutputBytes: LSP_MAX_TEXT_BYTES,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: async (input, context) =>
      spec.run(spec.runtimeInputSchema.parse(input) as never, port, context),
    ...(spec.validateInput ? { validateInput: spec.validateInput } : {}),
    formatModelContent: (output) => (output as LspToolOutput).text,
    inputSchema: spec.inputSchema,
    outputSchema: LspToolOutputJsonSchema,
    runtimeInputSchema: spec.runtimeInputSchema,
    runtimeOutputSchema: LspToolOutputSchema,
    permission: {
      permission: "read",
      reason: "Language server queries read source files and never modify the workspace",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["path", "input"],
      alwaysAllowPatternSources: ["path", "input"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: LSP_MAX_TEXT_BYTES,
      maxModelBytes: LSP_MAX_TEXT_BYTES,
      strategy: "truncate",
      preview: { maxBytes: LSP_MAX_TEXT_BYTES, direction: "head" },
    },
    timeout: { defaultMs: LSP_TIMEOUT_MS, maxMs: LSP_TIMEOUT_MS, allowCallOverride: false },
    cancellation: {
      supported: true,
      cleanup: "none",
      userVisibleMessage: "The language server query was cancelled",
    },
    trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
  };
}

function fromResult<T>(
  result: LspResult<T>,
  format: (value: T, server: string) => Omit<LspToolOutput, "status" | "server">,
): LspToolOutput {
  if (result.status !== "ok") {
    return {
      status: result.status,
      ...("server" in result && result.server ? { server: result.server } : {}),
      text: result.message,
      itemCount: 0,
      truncated: false,
    };
  }
  const formatted = format(result.value, result.server);
  const capped = capText(formatted.text);
  return {
    ...formatted,
    status: "ok",
    server: result.server,
    text: capped.text,
    truncated: formatted.truncated || capped.truncated,
  };
}

function requirePosition(input: unknown): ToolInputValidationResult {
  if (isRecord(input) && input.character === undefined && input.symbol === undefined) {
    return { result: false, errorCode: POSITION_MISSING_CODE, message: `Missing position. ${POSITION_HELP}` };
  }
  return { result: true };
}

function workspaceOf(context: ToolExecutionContext): LspWorkspaceRef {
  return {
    workspaceRoot: context.workspaceRoot,
    ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
  };
}

function resolveFile(filePath: string, context: ToolExecutionContext): string {
  return resolveWorkspacePath({
    inputPath: filePath,
    operation: "read",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
}

function positionRequest(
  input: { file_path: string; line: number; character?: number; symbol?: string; occurrence?: number },
  context: ToolExecutionContext,
): LspPositionRequest {
  return {
    workspace: workspaceOf(context),
    filePath: resolveFile(input.file_path, context),
    line: input.line,
    ...(input.character === undefined ? {} : { character: input.character }),
    ...(input.symbol === undefined ? {} : { symbol: input.symbol }),
    ...(input.occurrence === undefined ? {} : { occurrence: input.occurrence }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
