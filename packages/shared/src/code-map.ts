import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

// Code map (specs/code-map.md): shared types for the Local Host service, Settings → Code map and the
// agent → Host `interaction/codeMap` reverse request.

/** Main hands the packaged Tree-sitter WebAssembly folder to the Host with this variable. */
export const CODE_MAP_TREE_SITTER_WASM_DIR_ENV = "ORVLET_TREE_SITTER_WASM_DIR";

export const CODE_MAP_LANGUAGES = ["typescript", "tsx", "javascript", "python", "rust", "java"] as const;
export type CodeMapLanguage = (typeof CODE_MAP_LANGUAGES)[number];

export type CodeMapDefinitionKind =
  | "function"
  | "class"
  | "method"
  | "interface"
  | "type"
  | "enum"
  | "namespace"
  | "variable";

export const CODE_MAP_MAX_FILES = 8_000;
export const CODE_MAP_FILE_MAX_BYTES = 1024 * 1024;
export const CODE_MAP_MAX_DEFINITIONS_PER_FILE = 2_000;
export const CODE_MAP_MAX_REFERENCE_NAMES_PER_FILE = 4_000;
export const CODE_MAP_MAX_CALLS_PER_FILE = 4_000;
export const CODE_MAP_MAX_IMPORTS_PER_FILE = 500;
export const CODE_MAP_MAX_CHUNKS = 20_000;
export const CODE_MAP_CHUNK_MAX_CHARS = 1_600;
export const CODE_MAP_SIGNATURE_MAX_CHARS = 160;
export const CODE_MAP_BUDGET_MIN_TOKENS = 256;
export const CODE_MAP_BUDGET_MAX_TOKENS = 8_192;
export const CODE_MAP_BUDGET_DEFAULT_TOKENS = 1_024;
export const CODE_MAP_RESULT_MAX_LIMIT = 50;
export const CODE_MAP_QUERY_MAX_CHARS = 500;
/** The most text one answer carries back to the agent. */
export const CODE_MAP_TEXT_MAX_CHARS = 60_000;
export const CODE_MAP_REMOTE_UNSUPPORTED = "Code maps for remote projects are not supported.";

// Task context packets (specs/code-map.md, "Task context packets").
export const CODE_MAP_PACKET_FORMAT = "orvlet.code-context/1";
export const CODE_MAP_PACKET_DEFAULT_TOKENS = 2_048;
export const CODE_MAP_PACKET_TASK_MAX_CHARS = 2_000;
export const CODE_MAP_PACKET_MAX_DIAGNOSTICS = 50;
export const CODE_MAP_PACKET_DIAGNOSTIC_MAX_CHARS = 300;
/** Project files a packet verifies (stat + sha256) at most; the rest are reported as not verified. */
export const CODE_MAP_PACKET_MAX_FILES = 40;
/** packet: the longest pasted stack trace or error log accepted. */
export const CODE_MAP_PACKET_STACK_TRACE_MAX_CHARS = 20_000;

export const CODE_MAP_ACTIONS = [
  "map",
  "symbols",
  "outline",
  "slice",
  "dependencies",
  "architecture",
  "search",
  "topics",
  "packet",
] as const;
export type CodeMapAction = (typeof CODE_MAP_ACTIONS)[number];

const pathArgument = z.string().trim().min(1).max(4_096);
const nameArgument = z.string().trim().min(1).max(CODE_MAP_QUERY_MAX_CHARS);

/** A diagnostic the caller observed (a compiler, linter or test line); the packet anchors it to a scope. */
export const codeMapDiagnosticSchema = z
  .object({
    path: pathArgument,
    line: z.number().int().min(1).max(10_000_000).optional(),
    message: z.string().trim().min(1).max(CODE_MAP_PACKET_DIAGNOSTIC_MAX_CHARS),
  })
  .strict();
export type CodeMapDiagnostic = z.infer<typeof codeMapDiagnosticSchema>;

export const codeMapQuerySchema = z
  .object({
    action: z.enum(CODE_MAP_ACTIONS),
    query: nameArgument.optional(),
    /** packet: what the agent is about to do, kept in the packet for provenance. */
    task: z.string().trim().min(1).max(CODE_MAP_PACKET_TASK_MAX_CHARS).optional(),
    /** packet: observed diagnostics to anchor. */
    diagnostics: z.array(codeMapDiagnosticSchema).max(CODE_MAP_PACKET_MAX_DIAGNOSTICS).optional(),
    /** packet: a pasted stack trace or error log; the frames it names in this workspace come first. */
    stackTrace: z.string().min(1).max(CODE_MAP_PACKET_STACK_TRACE_MAX_CHARS).optional(),
    path: pathArgument.optional(),
    line: z.number().int().min(1).max(10_000_000).optional(),
    symbol: nameArgument.optional(),
    focusFiles: z.array(pathArgument).max(50).optional(),
    focusSymbols: z.array(nameArgument).max(50).optional(),
    budgetTokens: z.number().int().min(CODE_MAP_BUDGET_MIN_TOKENS).max(CODE_MAP_BUDGET_MAX_TOKENS).optional(),
    limit: z.number().int().min(1).max(CODE_MAP_RESULT_MAX_LIMIT).optional(),
  })
  .strict();
export type CodeMapQuery = z.infer<typeof codeMapQuerySchema>;

export type CodeMapSearchSignal = "exact" | "bm25" | "vector";

export type CodeMapPacketFreshness = "fresh" | "stale" | "unavailable";

/** Packet only: the envelope's accounting, repeated outside the serialized text for callers. */
export interface CodeMapPacketSummary {
  /** Estimated tokens of the whole serialized envelope (`text`). */
  tokens: number;
  budgetTokens: number;
  freshness: CodeMapPacketFreshness;
  /** Git commit the packet observed, when the project is a repository. */
  revision?: string;
  /** Items left out of the packet (budget, missing, stale, unreadable or unresolved). */
  omitted: number;
  /** Indexed files whose current content differs from the index (same size and mtime or not). */
  staleFiles?: string[];
}

export interface CodeMapQueryResult {
  action: CodeMapAction;
  /** Rendered answer (map, list, outline, slice, Mermaid source, search passages or a packet envelope). */
  text: string;
  indexedFiles: number;
  truncated?: boolean;
  /** Search only: the ranked lists that were fused. */
  signals?: CodeMapSearchSignal[];
  /** Why vectors were not used although embeddings are configured. */
  note?: string;
  packet?: CodeMapPacketSummary;
}

export interface CodeMapWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Set for a runtime of a remote session; such a workspace is remote whatever its path or identity. */
  remoteSessionId?: string;
}

export const codeMapWorkspaceRefSchema = z
  .object({
    workspacePath: z.string().min(1).max(4_096),
    workspaceIdentity: z.string().max(4_096).optional(),
    remoteSessionId: z.string().max(256).optional(),
  })
  .strict();

export type CodeMapIndexState = "not-built" | "queued" | "building" | "built" | "failed";

export interface CodeMapEmbeddingStatus {
  /** A provider is chosen in Settings → Knowledge. */
  configured: boolean;
  /** Provider identity (endpoint|model or engine|model); never a key. */
  identity?: string;
  /** Chunks whose vector was made with the current identity. */
  currentVectors: number;
  error?: string;
}

export interface CodeMapStatusView {
  workspaceKey: string;
  root: string;
  supported: boolean;
  unsupportedReason?: string;
  state: CodeMapIndexState;
  progress?: { processedFiles: number; totalFiles: number };
  indexedAt?: number;
  fileCount: number;
  definitionCount: number;
  referenceCount: number;
  chunkCount: number;
  languages: Partial<Record<CodeMapLanguage, number>>;
  skipped: { path: string; reason: string }[];
  skippedCount: number;
  limitReached: boolean;
  error?: string;
  embedding: CodeMapEmbeddingStatus;
}

export interface CodeMapFreshness {
  added: number;
  changed: number;
  removed: number;
  checkedAt: number;
}

export interface CodeMapChange {
  workspaceKey: string;
  kind: "progress" | "updated" | "deleted";
}

// ---- Protocol: agent → owning Host ----

export const orvletCodeMapRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    request: codeMapQuerySchema,
  })
  .strict();
export type OrvletCodeMapRequestParams = z.infer<typeof orvletCodeMapRequestParamsSchema>;

export const orvletCodeMapResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      action: z.enum(CODE_MAP_ACTIONS),
      text: z.string().max(CODE_MAP_TEXT_MAX_CHARS + 256),
      indexedFiles: z.number().int().nonnegative(),
      truncated: z.boolean().optional(),
      signals: z.array(z.enum(["exact", "bm25", "vector"])).max(3).optional(),
      note: z.string().max(2_000).optional(),
      packet: z
        .object({
          tokens: z.number().int().nonnegative(),
          budgetTokens: z.number().int().positive(),
          freshness: z.enum(["fresh", "stale", "unavailable"]),
          revision: z.string().max(64).optional(),
          omitted: z.number().int().nonnegative(),
          staleFiles: z.array(z.string().max(4_096)).max(CODE_MAP_PACKET_MAX_FILES).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type OrvletCodeMapResponse = z.infer<typeof orvletCodeMapResponseSchema>;
