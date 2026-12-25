// Source texts for the reachability call graph: the working tree through the file-system port, or a
// commit through one read-only `git grep` (specs/security-finding-validation.md, "Reachability").

import { isAbsolute, relative, resolve, sep } from "node:path";
import type { SecurityReachability, SecurityThreat, SecurityThreatModel } from "@orvlet/contracts";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { runReadOnlyGit } from "../git-read.js";
import { toolTrace } from "../multi-file-change.js";
import type { ToolExecutionContext } from "../types.js";
import { buildCallGraph, definitionAt, findDefinition, isTraceableFile, traceReachability, type CallGraph } from "./call-graph.js";

export const TRACE_MAX_FILES = 5_000;
const TRACE_MAX_FILE_BYTES = 1024 * 1024;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", ".next", ".turbo", ".cache", "vendor"]);
const TRACEABLE_PATHSPECS = ["*.js", "*.mjs", "*.cjs", "*.jsx", "*.ts", "*.tsx", "*.mts", "*.cts", "*.py"];

function skipped(file: string): boolean {
  return file.split("/").slice(0, -1).some((segment) => SKIPPED_FOLDERS.has(segment)) || isSecretFilePath(file);
}

export interface GraphSource {
  graph: CallGraph;
  files: number;
  truncated: boolean;
  notes: string[];
}

export async function workingTreeGraph(context: ToolExecutionContext): Promise<GraphSource> {
  const port = context.fileSystemPort!;
  const listed = await port.searchFiles(
    { path: context.workspaceRoot, pattern: "**/*", maxResults: TRACE_MAX_FILES * 4, trace: toolTrace(context) },
    { signal: context.abortSignal },
  );
  const files: string[] = [];
  for (const entry of listed.files) {
    const absolute = isAbsolute(entry) ? entry : resolve(context.workspaceRoot, entry);
    const rel = relative(context.workspaceRoot, absolute).split(sep).join("/");
    if (!rel || rel.startsWith("..") || !isTraceableFile(rel) || skipped(rel)) continue;
    files.push(rel);
  }
  files.sort();
  const texts: { file: string; content: string }[] = [];
  for (const file of files.slice(0, TRACE_MAX_FILES)) {
    if (context.abortSignal.aborted) break;
    try {
      const read = await port.readTextFile(
        { path: resolve(context.workspaceRoot, file), maxBytes: TRACE_MAX_FILE_BYTES, trace: toolTrace(context) },
        { signal: context.abortSignal },
      );
      if (!read.truncated) texts.push({ file, content: read.content });
    } catch {
      // Unreadable files simply do not join the graph.
    }
  }
  const truncated = listed.truncated || files.length > TRACE_MAX_FILES;
  return {
    graph: buildCallGraph(texts),
    files: texts.length,
    truncated,
    notes: truncated ? [`Only the first ${TRACE_MAX_FILES} source files were traced.`] : [],
  };
}

/** Every line of the traceable text files at `commit`, from one `git grep -z -n -I -e ""`. */
export async function commitGraph(context: ToolExecutionContext, toolName: string, commit: string): Promise<GraphSource | { error: string }> {
  const result = await runReadOnlyGit(
    context,
    ["grep", "-z", "-n", "-I", "--no-color", "-e", "", commit, "--", ...TRACEABLE_PATHSPECS],
    { toolName, maxBytes: 64 * 1024 * 1024, okExitCodes: (code) => code === 0 || code === 1 },
  );
  if (!result.ok) return { error: `The code at ${commit.slice(0, 12)} could not be read (${result.message}).` };
  const byFile = new Map<string, string[]>();
  const prefix = `${commit}:`;
  for (const record of result.stdout.split("\n")) {
    if (!record) continue;
    const [name, lineText, ...rest] = record.split("\0");
    if (!name || lineText === undefined) continue;
    const file = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    if (skipped(file)) continue;
    const lines = byFile.get(file) ?? [];
    lines[Number(lineText) - 1] = rest.join("\0");
    byFile.set(file, lines);
  }
  const files = [...byFile.keys()].sort();
  const texts = files.slice(0, TRACE_MAX_FILES).map((file) => ({ file, content: Array.from(byFile.get(file)!, (line) => line ?? "").join("\n") }));
  const truncated = files.length > TRACE_MAX_FILES;
  return {
    graph: buildCallGraph(texts),
    files: texts.length,
    truncated,
    notes: truncated ? [`Only the first ${TRACE_MAX_FILES} source files were traced.`] : [],
  };
}

/** Reachability of a threat's sink, or of the function holding `target`, from its entry point. */
export function traceThreat(
  graph: CallGraph,
  model: SecurityThreatModel,
  threat: SecurityThreat,
  target?: { file: string; line: number },
): { target: string; reachability: SecurityReachability } {
  const entry = model.entryPoints.find((candidate) => candidate.id === threat.entryPoint)!;
  const from = findDefinition(graph, entry.file, entry.symbol);
  const label = target ? `${target.file}:${target.line}` : threat.sink ? `${threat.sink.symbol} (${threat.sink.file})` : "(no sink)";
  if (!from) {
    return { target: label, reachability: { status: "unknown", path: [], reason: `The entry point ${entry.symbol} was not found in ${entry.file}.` } };
  }
  const to = target ? definitionAt(graph, target.file, target.line) : threat.sink ? findDefinition(graph, threat.sink.file, threat.sink.symbol) : undefined;
  if (!to) {
    return {
      target: label,
      reachability: {
        status: "unknown",
        path: [],
        reason: target ? `No function definition contains ${label}.` : threat.sink ? `The sink ${threat.sink.symbol} was not found in ${threat.sink.file}.` : "The threat names no sink.",
      },
    };
  }
  return { target: label, reachability: traceReachability(graph, from, to) };
}
