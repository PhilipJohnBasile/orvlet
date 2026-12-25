import { describeMcpResourceRequest } from "./permissionMcpResource.js";
import type { PermissionPresentation } from "./permissionPresentationTypes.js";

/** Pseudo-tool of the artifact review pause (specs/review-feedback.md, section 2). */
export const ARTIFACT_REVIEW_PERMISSION_TOOL_NAME = "ArtifactReview";

const MAX_TARGET_CHARS = 300;

/** The presentation of an artifact review pause, or null for other tools. */
export function describeArtifactReviewRequest(toolName: string, input: unknown): PermissionPresentation | null {
  if (toolName !== ARTIFACT_REVIEW_PERMISSION_TOOL_NAME) return null;
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const file = typeof record.file_path === "string" ? record.file_path.trim() : "";
  const name = file.split(/[\\/]/).filter(Boolean).pop() ?? file;
  return {
    category: "artifactReview",
    action: { id: "permission.action.artifactReview" },
    title: { id: "permission.title.artifactReview", values: { file: name || "the artifact" } },
    risk: { id: "permission.risk.artifactReview" },
    targets: file
      ? [
          {
            kind: "file",
            label: { id: "permission.target.file" },
            value: file.length > MAX_TARGET_CHARS ? `${file.slice(0, MAX_TARGET_CHARS - 1)}…` : file,
          },
        ]
      : [],
  };
}

/** MCP resource tools (specs/mcp-resources.md) and the artifact review pause, or null. */
export function describeResourceOrReviewRequest(toolName: string, input: unknown): PermissionPresentation | null {
  return describeMcpResourceRequest(toolName, input) ?? describeArtifactReviewRequest(toolName, input);
}
