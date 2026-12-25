import { z } from "zod";
import {
  CODE_MAP_PACKET_DIAGNOSTIC_MAX_CHARS,
  CODE_MAP_PACKET_MAX_DIAGNOSTICS,
  CODE_MAP_PACKET_STACK_TRACE_MAX_CHARS,
  CODE_MAP_PACKET_TASK_MAX_CHARS,
} from "@orvlet/shared";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// CodeMap (specs/code-map.md): the owning Host's Tree-sitter code map of this project — a
// PageRank-ranked repository map, symbol lookup, outlines, scope slices, dependencies, an
// architecture diagram, hybrid code search and revision-bound task context packets.

export const CODE_MAP_TOOL_NAME = "CodeMap";

const pathSchema = z.string().trim().min(1).max(4_096);
const nameSchema = z.string().trim().min(1).max(500);

const diagnosticSchema = z
  .object({
    path: pathSchema.describe("File the diagnostic is about, relative to the project folder."),
    line: contractInteger().min(1).max(10_000_000).optional().describe("1-based line the diagnostic points at."),
    message: z.string().trim().min(1).max(CODE_MAP_PACKET_DIAGNOSTIC_MAX_CHARS).describe("The observed error or warning line."),
  })
  .strict();

export const CodeMapInputSchema = z
  .object({
    action: z
      .enum(["map", "symbols", "outline", "slice", "dependencies", "architecture", "search", "topics", "packet"])
      .describe(
        "map: repository map ranked by PageRank within budgetTokens (pass focusFiles/focusSymbols from the conversation). " +
          "symbols: fuzzy lookup of definitions (query). outline: symbol tree of one file (path). " +
          "slice: the enclosing scopes and body around path+line or a symbol. dependencies: calls, callers and references of a symbol, " +
          "or imports and users of a file (path). architecture: Mermaid diagram of module dependencies. " +
          "search: exact, keyword and semantic code search (query). topics: files grouped by meaning (needs embeddings). " +
          "packet: a revision-bound, budgeted context packet for one task (task plus focusFiles/focusSymbols/diagnostics, or a pasted stackTrace).",
      ),
    query: nameSchema.optional().describe("Symbol name for symbols, or words/code for search."),
    task: z.string().trim().min(1).max(CODE_MAP_PACKET_TASK_MAX_CHARS).optional().describe("packet: what you are about to do in this project."),
    diagnostics: z.array(diagnosticSchema).max(CODE_MAP_PACKET_MAX_DIAGNOSTICS).optional().describe("packet: errors or warnings you already observed."),
    stackTrace: z
      .string()
      .min(1)
      .max(CODE_MAP_PACKET_STACK_TRACE_MAX_CHARS)
      .optional()
      .describe("packet: a Python, Node, Rust or Java stack trace or error log, pasted as is; the workspace files and lines it names become the first anchors."),
    path: pathSchema.optional().describe("File path relative to the project folder (a unique suffix is enough)."),
    line: contractInteger().min(1).max(10_000_000).optional().describe("1-based line for slice."),
    symbol: nameSchema.optional().describe("Symbol name (or Class.method) for slice and dependencies."),
    focusFiles: z.array(pathSchema).max(50).optional().describe("map and packet: files the conversation is about."),
    focusSymbols: z.array(nameSchema).max(50).optional().describe("map and packet: identifiers the conversation mentions."),
    budgetTokens: contractInteger().min(256).max(8_192).optional().describe("map and packet: token budget (map default 1024, packet default 2048)."),
    limit: contractInteger().min(1).max(50).optional().describe("Maximum results for symbols, dependencies and search."),
  })
  .strict();

export type CodeMapInput = z.infer<typeof CodeMapInputSchema>;

export const CodeMapInputJsonSchema = lazyToolJsonSchema(CodeMapInputSchema);

export const CodeMapOutputSchema = z
  .object({
    status: z.enum(["success", "unavailable", "failed"]),
    action: z.string(),
    text: z.string(),
    indexedFiles: contractInteger().nonnegative().optional(),
    truncated: z.boolean().optional(),
    signals: z.array(z.enum(["exact", "bm25", "vector"])).optional(),
    note: z.string().optional(),
    packet: z
      .object({
        tokens: contractInteger().nonnegative(),
        budgetTokens: contractInteger().positive(),
        freshness: z.enum(["fresh", "stale", "unavailable"]),
        revision: z.string().max(64).optional(),
        omitted: contractInteger().nonnegative(),
        staleFiles: z.array(z.string().max(4_096)).max(40).optional(),
      })
      .strict()
      .optional(),
    error: z.string().optional(),
  })
  .strict();

export type CodeMapOutput = z.infer<typeof CodeMapOutputSchema>;

export const CodeMapOutputJsonSchema = lazyToolJsonSchema(CodeMapOutputSchema);
