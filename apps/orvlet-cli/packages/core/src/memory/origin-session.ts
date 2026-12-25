import { Document, isMap, parseDocument } from "yaml";

import { frontmatterHasAliases } from "./frontmatter-aliases.js";

import { memoryFileRelativePath } from "./memory-file-path.js";

const MEMORY_FRONTMATTER_PATTERN =
  /^(\uFEFF?---(?:\r\n|\n))([\s\S]*?)((?:\r\n|\n)---)(?=(?:\r\n|\n)|$)/u;

export function stampMemoryOriginSessionId(input: {
  content: string;
  filePath: string;
  memoryRoot: string | undefined;
  sessionId: string;
}): string {
  if (
    !input.memoryRoot ||
    !input.filePath.endsWith(".md") ||
    memoryFileRelativePath(input.memoryRoot, input.filePath) === undefined
  ) {
    return input.content;
  }

  const match = MEMORY_FRONTMATTER_PATTERN.exec(input.content);
  if (!match) return input.content;

  const opening = match[1]!;
  const frontmatter = match[2]!;
  const closing = match[3]!;
  let document: Document = parseDocument(frontmatter);
  if (document.errors.length > 0) return input.content;
  // Anchors and aliases could make `metadata` resolve to values this stamp never sees; rebuild the
  // frontmatter from its resolved values so the stamped file is plain.
  if (frontmatterHasAliases(document)) document = new Document(document.toJS(), { aliasDuplicateObjects: false });

  try {
    if (document.get("metadata", true) === undefined) document.set("metadata", {});
    const metadata = document.get("metadata", true);
    if (!isMap(metadata)) return input.content;

    const existingOrigin = metadata.get("originSessionId");
    const hasOrigin = typeof existingOrigin === "string" && existingOrigin.length > 0;
    // Provenance (specs/agent-memory.md): a file the model wrote is the model's, and a pin approval
    // the model could have copied or kept through its own edit does not count.
    const alreadyModel = metadata.get("author") === "model" && !metadata.has("pinnedBy");
    if (hasOrigin && alreadyModel) return input.content;

    if (!hasOrigin) {
      // Only a file without an origin gains node_type and the origin, in that order.
      metadata.delete("node_type");
      metadata.items.unshift(document.createPair("node_type", "memory"));
      metadata.set("originSessionId", input.sessionId);
    }
    metadata.set("author", "model");
    metadata.delete("pinnedBy");
  } catch {
    // non- mapping of metadata not to repair; Memory The file format is still prompt and restrictions.
    return input.content;
  }

  const lineEnding = opening.endsWith("\r\n") ? "\r\n" : "\n";
  const stampedFrontmatter = document.toString().replace(/\n$/u, "").replace(/\n/gu, lineEnding);
  return `${opening}${stampedFrontmatter}${closing}${input.content.slice(match[0].length)}`;
}
