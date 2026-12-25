// ============================================================
// Spec graph write tools: SpecCreate, SpecEditFrontmatter (specs/spec-graph.md)
// ============================================================
// Both are workspace writes under the same approval as Write and Edit: permission "edit", the
// `file_path` rules, and a path that must stay inside the workspace. SpecEditFrontmatter rewrites the
// frontmatter block only; the bytes after the closing fence are copied unchanged.

import {
  SPEC_CREATE_TOOL_NAME,
  SPEC_EDIT_FRONTMATTER_TOOL_NAME,
  SpecCreateInputSchema,
  SpecCreateOutputSchema,
  SpecEditFrontmatterInputSchema,
  SpecEditFrontmatterOutputSchema,
  isFileSystemPortError,
  type ModelMessageContent,
  type SpecCreateOutput,
  type SpecEditFrontmatterOutput,
} from "@orvlet/contracts";
import {
  FIELDS,
  checkSpecPath,
  isSpec,
  linkTargets,
  LINK_KINDS,
  parseFile,
  scalar,
  serializeFrontmatter,
  updateFrontmatterText,
  type FrontmatterEdit,
  type Frontmatter,
} from "@orvlet/shared/spec-graph";
import type { ToolHandler } from "../types.js";
import { isFailure, resolveInsideWorkspace, specIndexFor } from "./spec-graph-support.js";

const MAX_EDIT_BYTES = 4_000_000;

function scaffoldBody(title: string, type: string): string {
  const headings = type === "task-spec" ? ["Goal", "Constraints", "Done when"] : ["Purpose", "Boundaries", "Contracts"];
  return [`# ${title}`, "", ...headings.flatMap((heading) => [`## ${heading}`, ""])].join("\n");
}

function danglingWarnings(
  graph: Awaited<ReturnType<import("@orvlet/shared/spec-graph").SpecIndex["graph"]>>,
  fm: Frontmatter,
  ownId: string,
): string[] {
  const warnings: string[] = [];
  for (const kind of LINK_KINDS) {
    for (const target of linkTargets(fm, kind)) {
      if (target !== ownId && !graph.nodes.has(target)) warnings.push(`${kind} "${target}" does not match any indexed spec yet.`);
    }
  }
  return warnings;
}

export const specCreateHandler: ToolHandler = async (input, context) => {
  const parsed = SpecCreateInputSchema.parse(input);
  const fail = (error: string): SpecCreateOutput => ({ status: "failed", error });
  const port = context.fileSystemPort;
  if (!port?.writeBinaryFile) return fail("The file-system port cannot write files for the spec tools.");
  const checked = checkSpecPath(parsed.file_path);
  if ("error" in checked) return fail(checked.error);
  const resolved = await resolveInsideWorkspace(context, checked.rel);
  if ("error" in resolved) return fail(resolved.error);
  const index = specIndexFor(context);
  if (isFailure(index)) return fail(index.error);
  const graph = await index.graph();
  if (graph.nodes.has(parsed.id)) return fail(`Spec id "${parsed.id}" is already in use.`);

  const fm: Frontmatter = { [FIELDS.id]: parsed.id, [FIELDS.type]: parsed.type };
  if (parsed.status !== undefined) fm[FIELDS.status] = parsed.status;
  fm[FIELDS.title] = parsed.title;
  if (parsed.parent !== undefined) fm[FIELDS.parent] = parsed.parent;
  if (parsed.dependsOn?.length) fm[FIELDS.dependsOn] = parsed.dependsOn;
  if (parsed.references?.length) fm[FIELDS.references] = parsed.references;
  if (parsed.implements?.length) fm[FIELDS.implements] = parsed.implements;
  if (parsed.covers?.length) fm[FIELDS.covers] = parsed.covers;
  if (parsed.tags?.length) fm[FIELDS.tags] = parsed.tags;
  const content = `${serializeFrontmatter(fm)}\n${scaffoldBody(parsed.title, parsed.type)}`;
  const written = parseFile(content).frontmatter;
  if (!isSpec(written) || scalar(written, FIELDS.id) !== parsed.id) {
    return fail("Refusing to write: the frontmatter would not read back as this spec (check the id, type and title).");
  }
  try {
    await port.writeBinaryFile(
      { path: resolved.abs, content: new TextEncoder().encode(content), createParents: true, exclusive: true },
      { signal: context.abortSignal },
    );
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "already_exists") return fail(`File already exists: ${checked.rel}`);
    throw error;
  }
  const warnings = danglingWarnings(graph, fm, parsed.id);
  return { status: "success", filePath: checked.rel, id: parsed.id, ...(warnings.length > 0 ? { warnings } : {}) } satisfies SpecCreateOutput;
};

export const specEditFrontmatterHandler: ToolHandler = async (input, context) => {
  const parsed = SpecEditFrontmatterInputSchema.parse(input);
  const fail = (error: string): SpecEditFrontmatterOutput => ({ status: "failed", error });
  const port = context.fileSystemPort;
  if (!port?.writeBinaryFile) return fail("The file-system port cannot write files for the spec tools.");
  const checked = checkSpecPath(parsed.file_path);
  if ("error" in checked) return fail(checked.error);
  const resolved = await resolveInsideWorkspace(context, checked.rel);
  if ("error" in resolved) return fail(resolved.error);

  let bytes: Uint8Array;
  let revisionId: string | undefined;
  try {
    const read = await port.readBinaryFile({ path: resolved.abs, maxBytes: MAX_EDIT_BYTES }, { signal: context.abortSignal });
    bytes = read.content;
    revisionId = read.revision?.id;
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") return fail(`No such file: ${checked.rel}`);
    throw error;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return fail(`${checked.rel} is not valid UTF-8; frontmatter edits are refused so no bytes change.`);
  }
  context.verifyReadContent?.(resolved.abs, text);
  if (!isSpec(parseFile(text).frontmatter)) {
    return fail(
      `${checked.rel} has no spec frontmatter (id and type), so there is nothing to edit; specs indexed without frontmatter are never given any. Use Edit for prose.`,
    );
  }
  const edit: FrontmatterEdit = {
    set: parsed.set,
    remove: parsed.remove,
    addList: parsed.addList,
    removeList: parsed.removeList,
  };
  const result = updateFrontmatterText(text, edit);
  if ("error" in result) return fail(result.error);
  const id = scalar(parseFile(result.content).frontmatter ?? {}, FIELDS.id);
  if (result.content === text) return { status: "success", filePath: checked.rel, ...(id ? { id } : {}), changed: false } satisfies SpecEditFrontmatterOutput;

  // Refuse to replace a file that changed since it was read.
  const current = await port.stat({ path: resolved.abs }, { signal: context.abortSignal });
  if (revisionId !== undefined && current.revision?.id !== undefined && current.revision.id !== revisionId) {
    return fail(`${checked.rel} changed while it was being edited; run the edit again.`);
  }
  await port.writeBinaryFile({ path: resolved.abs, content: new TextEncoder().encode(result.content) }, { signal: context.abortSignal });

  const index = specIndexFor(context);
  const warnings: string[] = [];
  if (!isFailure(index)) {
    const graph = await index.graph();
    const fm = parseFile(result.content).frontmatter;
    if (fm && id) warnings.push(...danglingWarnings(graph, fm, id));
  }
  return { status: "success", filePath: checked.rel, ...(id ? { id } : {}), changed: true, ...(warnings.length > 0 ? { warnings } : {}) } satisfies SpecEditFrontmatterOutput;
};

export function formatSpecCreateModelContent(output: unknown): ModelMessageContent {
  const parsed = SpecCreateOutputSchema.safeParse(output);
  if (!parsed.success) return "SpecCreate returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "success") return `${SPEC_CREATE_TOOL_NAME} failed: ${data.error ?? "unknown error"}`;
  return [`Created ${data.filePath} (id: ${data.id}).`, ...(data.warnings ?? []).map((w) => `Warning: ${w}`)].join("\n");
}

export function formatSpecEditFrontmatterModelContent(output: unknown): ModelMessageContent {
  const parsed = SpecEditFrontmatterOutputSchema.safeParse(output);
  if (!parsed.success) return "SpecEditFrontmatter returned an invalid result.";
  const data = parsed.data;
  if (data.status !== "success") return `${SPEC_EDIT_FRONTMATTER_TOOL_NAME} failed: ${data.error ?? "unknown error"}`;
  return [
    data.changed ? `Updated the frontmatter of ${data.filePath}; the body is unchanged.` : `The frontmatter of ${data.filePath} already had these values; nothing was written.`,
    ...(data.warnings ?? []).map((w) => `Warning: ${w}`),
  ].join("\n");
}
