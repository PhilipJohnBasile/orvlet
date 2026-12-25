import { nanoid } from "nanoid";
import type { CodeViewerSource, FileCodeViewerSource } from "@/lib/codeViewer.js";
import { decodeFilePathUriEscapes, getPathLeaf } from "@/lib/path.js";

/** A fresh request id belongs to a click, never a render or a file refresh. */
export function fileLinkPreviewSource(
  target: Omit<FileCodeViewerSource, "type" | "title" | "openMode" | "lineRequestId">,
): FileCodeViewerSource {
  const { path, workspacePath, workspaceIdentity, workspaceRemoteSessionId, line, column, lineRanges } = target;
  return {
    type: "file", title: getPathLeaf(path), path, workspacePath, workspaceIdentity, workspaceRemoteSessionId,
    ...(line && Number.isSafeInteger(line) && line > 0 ? {
      line, lineRequestId: nanoid(),
      ...(column && Number.isSafeInteger(column) && column > 0 ? { column } : {}),
      ...(lineRanges?.length ? { lineRanges } : {}),
    } : {}),
  };
}

export function normalizeCodeViewerSource(source: CodeViewerSource): CodeViewerSource {
  const decodedTitle = decodeFilePathUriEscapes(source.title);

  if (!("path" in source) || !source.path) {
    return decodedTitle === source.title ? source : { ...source, title: decodedTitle };
  }

  const decodedPath = decodeFilePathUriEscapes(source.path);
  const sourceLeaf = getPathLeaf(source.path);
  const decodedLeaf = getPathLeaf(decodedPath);
  const title =
    source.title === sourceLeaf || source.title.trim().length === 0 ? decodedLeaf : decodedTitle;

  if (decodedPath === source.path && title === source.title) {
    return source;
  }

  return {
    ...source,
    title,
    path: decodedPath,
  };
}
