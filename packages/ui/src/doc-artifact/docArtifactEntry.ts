// The file-open route for doc artifacts (specs/doc-artifact.md, "Entry points"): a `.orvdoc.json`
// opened through the normal file path belongs in the artifact side pane, not the text editor. Pure.
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { DocArtifactTarget } from "@/artifacts/artifactSidePaneTab.js";

export const DOC_ARTIFACT_SUFFIX = ".orvdoc.json";

export function isDocArtifactPath(path: string): boolean {
  return path.trim().toLowerCase().endsWith(DOC_ARTIFACT_SUFFIX);
}

/** The doc tab target for a file open, or null for every other source. */
export function docArtifactTargetForSource(source: CodeViewerSource): DocArtifactTarget | null {
  if (source.type !== "file" || !isDocArtifactPath(source.path)) return null;
  return { kind: "doc", path: source.path, title: source.title || fileName(source.path) };
}

function fileName(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}
