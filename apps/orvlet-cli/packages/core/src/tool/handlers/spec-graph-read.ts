// ============================================================
// Spec graph read tools: SpecGrep, SpecGet, SpecSlice, SpecValidate (specs/spec-graph.md)
// ============================================================
// All four read the workspace's markdown specs through the runtime's file-system port. Their results
// carry text from project files, so the model sees them as untrusted data like a Read result.

import {
  SPEC_GREP_TOOL_NAME,
  SPEC_GET_TOOL_NAME,
  SPEC_SLICE_TOOL_NAME,
  SPEC_VALIDATE_TOOL_NAME,
  SPEC_LINK_REPAIR_TOOL_NAME,
  SpecLinkRepairInputSchema,
  SpecLinkRepairOutputSchema,
  type SpecLinkRepairOutput,
  SpecGetInputSchema,
  SpecGetOutputSchema,
  SpecGrepInputSchema,
  SpecGrepOutputSchema,
  SpecSliceInputSchema,
  SpecSliceOutputSchema,
  SpecValidateInputSchema,
  SpecValidateOutputSchema,
  type ModelMessageContent,
  type SpecGetOutput,
  type SpecGrepOutput,
  type SpecSliceOutput,
  type SpecValidateOutput,
} from "@orvlet/contracts";
import {
  LINK_KINDS,
  graphSlice,
  grepSpecs,
  linkTargets,
  lintSpecIndex,
  planSpecLinkRepair,
  validateGraph,
  type SpecNode,
} from "@orvlet/shared/spec-graph";
import type { ToolHandler } from "../types.js";
import { isFailure, specIndexFor, wrapSpecText } from "./spec-graph-support.js";

const MAX_LINE_CHARS = 4_000;
const MAX_SLICE_NODES = 300;
const MAX_REPORTED = 100;

function describeNode(node: SpecNode) {
  return { id: node.id, type: node.type, title: node.title, path: node.path, implicit: node.implicit };
}

function failure<T extends { status: "success" | "failed" }>(base: Omit<T, "status" | "error">, error: string): T {
  return { ...base, status: "failed", error } as unknown as T;
}

export const specGrepHandler: ToolHandler = async (input, context) => {
  const parsed = SpecGrepInputSchema.parse(input);
  const empty = { matches: [], truncated: false, indexedSpecs: 0 };
  const index = specIndexFor(context);
  if (isFailure(index)) return failure<SpecGrepOutput>(empty, index.error);
  if (parsed.regex) {
    try {
      new RegExp(parsed.pattern);
    } catch (error) {
      return failure<SpecGrepOutput>(empty, `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const entries = await index.contentEntries({
    ...(parsed.type !== undefined ? { type: parsed.type } : {}),
    ...(parsed.tag !== undefined ? { tag: parsed.tag } : {}),
    ...(parsed.parent !== undefined ? { parent: parsed.parent } : {}),
    ...(parsed.dependsOn !== undefined ? { dependsOn: parsed.dependsOn } : {}),
  });
  // Long lines are cut before matching so a hostile pattern cannot run on megabyte-long lines.
  const bounded = entries.map((entry) => ({
    ...entry,
    content: entry.content.split("\n").map((line) => (line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) : line)).join("\n"),
  }));
  const result = grepSpecs(bounded, {
    pattern: parsed.pattern,
    ...(parsed.regex !== undefined ? { regex: parsed.regex } : {}),
    ...(parsed.ignoreCase !== undefined ? { ignoreCase: parsed.ignoreCase } : {}),
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
  });
  return { status: "success", matches: result.matches, truncated: result.truncated, indexedSpecs: entries.length } satisfies SpecGrepOutput;
};

export const specGetHandler: ToolHandler = async (input, context) => {
  const { id } = SpecGetInputSchema.parse(input);
  const index = specIndexFor(context);
  if (isFailure(index)) return failure<SpecGetOutput>({}, index.error);
  const graph = await index.graph();
  const node = graph.nodes.get(id);
  if (!node) return failure<SpecGetOutput>({}, `No spec with id "${id}".`);
  const links: NonNullable<SpecGetOutput["links"]> = [];
  const linkedFrom: NonNullable<SpecGetOutput["linkedFrom"]> = [];
  for (const kind of LINK_KINDS) {
    for (const target of linkTargets(node.frontmatter, kind)) {
      const resolved = graph.nodes.get(target);
      links.push({ kind, id: target, resolved: resolved !== undefined, ...(resolved?.title ? { title: resolved.title } : {}) });
    }
    for (const from of graph.reverse[kind].get(id) ?? []) linkedFrom.push({ kind, id: from });
  }
  return { status: "success", node: { ...describeNode(node), frontmatter: node.frontmatter }, links, linkedFrom } satisfies SpecGetOutput;
};

export const specSliceHandler: ToolHandler = async (input, context) => {
  const parsed = SpecSliceInputSchema.parse(input);
  const empty = { root: parsed.root, direction: parsed.direction, nodes: [], edges: [], missing: [], truncated: false };
  const index = specIndexFor(context);
  if (isFailure(index)) return failure<SpecSliceOutput>(empty, index.error);
  const graph = await index.graph();
  if (!graph.nodes.has(parsed.root)) return failure<SpecSliceOutput>(empty, `No spec with id "${parsed.root}".`);
  const slice = graphSlice(graph, {
    root: parsed.root,
    direction: parsed.direction,
    ...(parsed.depth !== undefined ? { depth: parsed.depth } : {}),
    ...(parsed.edge !== undefined ? { edge: parsed.edge } : {}),
  });
  const truncated = slice.nodes.length > MAX_SLICE_NODES;
  return {
    status: "success",
    root: slice.root,
    direction: slice.direction,
    nodes: slice.nodes.slice(0, MAX_SLICE_NODES).map(describeNode),
    edges: slice.edges.slice(0, MAX_SLICE_NODES * 2),
    missing: slice.missing.slice(0, MAX_REPORTED),
    truncated,
  } satisfies SpecSliceOutput;
};

export const specValidateHandler: ToolHandler = async (input, context) => {
  SpecValidateInputSchema.parse(input);
  const empty = {
    valid: false,
    nodes: 0,
    implicitNodes: 0,
    danglingLinks: [],
    duplicateIds: [],
    parentCycles: [],
    lint: [],
    counts: { danglingLinks: 0, duplicateIds: 0, parentCycles: 0, lint: 0 },
    truncated: false,
  };
  const index = specIndexFor(context);
  if (isFailure(index)) return failure<SpecValidateOutput>(empty, index.error);
  const graph = await index.graph();
  const report = validateGraph(graph);
  const lint = await lintSpecIndex(index);
  const counts = { danglingLinks: report.danglingLinks.length, duplicateIds: report.duplicateIds.length, parentCycles: report.parentCycles.length, lint: lint.length };
  return {
    status: "success",
    valid: counts.danglingLinks + counts.duplicateIds + counts.parentCycles + counts.lint === 0,
    nodes: graph.nodes.size,
    implicitNodes: [...graph.nodes.values()].filter((node) => node.implicit).length,
    danglingLinks: report.danglingLinks.slice(0, MAX_REPORTED),
    duplicateIds: report.duplicateIds.slice(0, MAX_REPORTED),
    parentCycles: report.parentCycles.slice(0, MAX_REPORTED),
    lint: lint.slice(0, MAX_REPORTED),
    counts,
    truncated: Object.values(counts).some((count) => count > MAX_REPORTED),
  } satisfies SpecValidateOutput;
};

function label(node: { id: string; title?: string | undefined; implicit?: boolean }): string {
  return `${node.id}${node.title ? ` "${node.title}"` : ""}${node.implicit ? " (implicit)" : ""}`;
}

function formatFailure(tool: string, error: string | undefined): string {
  return `${tool} failed: ${error ?? "unknown error"}`;
}

export function formatSpecGrepModelContent(output: unknown): ModelMessageContent {
  const parsed = SpecGrepOutputSchema.safeParse(output);
  if (!parsed.success) return "SpecGrep returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "success") return formatFailure(SPEC_GREP_TOOL_NAME, data.error);
  const lines = data.matches.map((match) => `${match.path}:${match.line}: ${match.snippet}`);
  const text = lines.length > 0 ? lines.join("\n") : "No matches.";
  const tail = `${data.matches.length} match(es) in ${data.indexedSpecs} indexed spec(s)${data.truncated ? "; more matches were left out, narrow the pattern or filters" : ""}.`;
  return `${wrapSpecText(SPEC_GREP_TOOL_NAME, text)}\n${tail}`;
}

export function formatSpecGetModelContent(output: unknown): ModelMessageContent {
  const parsed = SpecGetOutputSchema.safeParse(output);
  if (!parsed.success) return "SpecGet returned an invalid result.";
  const { status, error, node, links = [], linkedFrom = [] } = parsed.data;
  if (status !== "success" || !node) return formatFailure(SPEC_GET_TOOL_NAME, error);
  const rows = [
    `id: ${node.id}`,
    `type: ${node.type}`,
    `title: ${node.title ?? ""}`,
    `path: ${node.path}${node.implicit ? " (implicit node: no frontmatter; derived from the path and text)" : ""}`,
    ...Object.entries(node.frontmatter).map(([key, value]) => `${key}: ${Array.isArray(value) ? `[${value.join(", ")}]` : value}`),
    ...links.map((link) => `-> ${link.kind} ${link.id}${link.resolved ? (link.title ? ` "${link.title}"` : "") : " (DANGLING)"}`),
    ...linkedFrom.map((link) => `<- ${link.kind} ${link.id}`),
  ];
  return wrapSpecText(SPEC_GET_TOOL_NAME, rows.join("\n"));
}

export function formatSpecSliceModelContent(output: unknown): ModelMessageContent {
  const parsed = SpecSliceOutputSchema.safeParse(output);
  if (!parsed.success) return "SpecSlice returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "success") return formatFailure(SPEC_SLICE_TOOL_NAME, data.error);
  const rows = [
    `${data.direction} of ${data.root}: ${data.nodes.length} node(s)`,
    ...data.nodes.map((node) => `${label(node)} [${node.type}] ${node.path}`),
    ...data.edges.map((edge) => `${edge.from} --${edge.kind}--> ${edge.to}`),
    ...(data.missing.length > 0 ? [`missing: ${data.missing.join(", ")}`] : []),
    ...(data.truncated ? ["(truncated)"] : []),
  ];
  return wrapSpecText(SPEC_SLICE_TOOL_NAME, rows.join("\n"));
}

export function formatSpecValidateModelContent(output: unknown): ModelMessageContent {
  const parsed = SpecValidateOutputSchema.safeParse(output);
  if (!parsed.success) return "SpecValidate returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "success") return formatFailure(SPEC_VALIDATE_TOOL_NAME, data.error);
  const rows = [
    `${data.valid ? "Valid" : "Invalid"}: ${data.nodes} spec(s) (${data.implicitNodes} implicit); ${data.counts.danglingLinks} dangling link(s), ${data.counts.duplicateIds} duplicate id(s), ${data.counts.parentCycles} parent cycle(s), ${data.counts.lint} lint finding(s).`,
    ...data.danglingLinks.map((d) => `dangling: ${d.from} (${d.fromPath}) ${d.kind} -> ${d.target}`),
    ...data.duplicateIds.map((d) => `duplicate id ${d.id}: ${d.paths.join(", ")}`),
    ...data.parentCycles.map((c) => `parent cycle: ${c.ids.join(" -> ")}`),
    ...data.lint.map((finding) => `lint ${finding.rule}: ${finding.message}${finding.line ? ` (line ${finding.line})` : ""}`),
    ...(data.truncated ? ["(lists are capped; fix these and run again)"] : []),
  ];
  return wrapSpecText(SPEC_VALIDATE_TOOL_NAME, rows.join("\n"));
}

export const specLinkRepairHandler: ToolHandler = async (input, context) => {
  const parsed = SpecLinkRepairInputSchema.parse(input);
  const index = specIndexFor(context);
  if (isFailure(index)) return failure<SpecLinkRepairOutput>({ frontmatter: [], wiki: [] }, index.error);
  const graph = await index.graph();
  if (!graph.nodes.has(parsed.id)) return failure<SpecLinkRepairOutput>({ frontmatter: [], wiki: [] }, `No spec has the id "${parsed.id}".`);
  if (graph.nodes.has(parsed.newId)) return failure<SpecLinkRepairOutput>({ frontmatter: [], wiki: [] }, `The id "${parsed.newId}" is already in use.`);
  const plan = await planSpecLinkRepair(index, parsed.id, parsed.newId);
  return { status: "success", id: plan.oldId, newId: plan.newId, frontmatter: plan.frontmatter, wiki: plan.wiki } satisfies SpecLinkRepairOutput;
};

export function formatSpecLinkRepairModelContent(output: unknown): ModelMessageContent {
  const parsed = SpecLinkRepairOutputSchema.safeParse(output);
  if (!parsed.success) return "SpecLinkRepair returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "success") return formatFailure(SPEC_LINK_REPAIR_TOOL_NAME, data.error);
  const total = data.frontmatter.length + data.wiki.length;
  if (total === 0) return `No spec links to "${data.id}", so renaming it to "${data.newId}" breaks nothing.`;
  const rows = [
    `Renaming "${data.id}" to "${data.newId}" leaves ${total} inbound link location(s) to repair. Change the id in the spec's own file first, then apply these edits (nothing has been changed by this tool):`,
    ...data.frontmatter.map((item) => `frontmatter ${item.kind} in ${item.path}: SpecEditFrontmatter ${JSON.stringify({ file_path: item.path, ...item.edit })}`),
    ...data.wiki.map((item) => `body [[${data.id}]] in ${item.path} at line(s) ${item.lines.join(", ")}: replace with [[${data.newId}]] using Edit`),
  ];
  return wrapSpecText(SPEC_LINK_REPAIR_TOOL_NAME, rows.join("\n"));
}
