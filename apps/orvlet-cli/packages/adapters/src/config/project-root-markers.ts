// Configurable project-root markers (specs/project-config-trust.md, "Project root markers").
// Pure: validates names; reading the user file stays in file-config.adapter.ts.
import { z } from "zod";
import type { ConfigDiagnostic } from "./schema.js";

export const MAX_PROJECT_ROOT_MARKERS = 8;

/** A single file or folder name: no separators, no `.`/`..`, no control characters. */
export const projectRootMarkerSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (name) =>
      name !== "." &&
      name !== ".." &&
      !/[\\/\u0000-\u001f]/u.test(name),
    "A project root marker must be a plain file or folder name",
  );

export const projectRootMarkersSchema = z.array(projectRootMarkerSchema).min(1).max(MAX_PROJECT_ROOT_MARKERS);

/** Reads the user file's `projectRootMarkers` from the parsed JSON; invalid values warn and are dropped. */
export function readProjectRootMarkers(parsed: unknown): {
  value?: string[];
  diagnostics: ConfigDiagnostic[];
} {
  if (typeof parsed !== "object" || parsed === null || !("projectRootMarkers" in parsed)) {
    return { diagnostics: [] };
  }
  const result = projectRootMarkersSchema.safeParse(
    (parsed as { projectRootMarkers: unknown }).projectRootMarkers,
  );
  if (result.success) return { value: result.data, diagnostics: [] };
  const reason = result.error.issues.map((issue) => issue.message).join("; ");
  return {
    diagnostics: [
      {
        code: "config_file_invalid",
        message: `projectRootMarkers: ${reason} (the default marker .git applies)`,
        path: "projectRootMarkers",
        severity: "warning",
      },
    ],
  };
}
