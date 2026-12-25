import { z } from "zod";
import { ARTIFACT_LIMITS, isSafeArtifactRelativePath, SHA256_HEX_PATTERN } from "./artifacts.js";

/** Private Host→Main descriptor. This is never accepted from a renderer. */
export const artifactFileMountSourcesSchema = z.object({
  dataRoot: z.string().min(1).max(4096),
  scopeKey: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  versionHash: z.string().regex(SHA256_HEX_PATTERN),
  entry: z.string().refine(isSafeArtifactRelativePath),
  files: z.array(z.object({
    path: z.string().refine(isSafeArtifactRelativePath),
    sha256: z.string().regex(SHA256_HEX_PATTERN),
    size: z.number().int().nonnegative().max(ARTIFACT_LIMITS.versionMaxBytes),
  }).strict()).min(1).max(ARTIFACT_LIMITS.maxAssets + 1),
  approvedCdnUrls: z.array(z.string().max(4096)).max(ARTIFACT_LIMITS.maxApprovedCdnUrls),
  live: z.object({ artifactId: z.string().regex(/^[a-f0-9]{24}$/u) }).strict().optional(),
}).strict().superRefine((request, context) => {
  const paths = new Set(request.files.map(file => file.path));
  if (paths.size !== request.files.length || !paths.has(request.entry)
    || request.files.reduce((sum, file) => sum + file.size, 0) > ARTIFACT_LIMITS.versionMaxBytes
    || request.files.some(file => file.path === request.entry && file.size > ARTIFACT_LIMITS.entryMaxBytes)) {
    context.addIssue({ code: "custom", message: "Invalid artifact file manifest" });
  }
});
export type ArtifactFileMountSources = z.infer<typeof artifactFileMountSourcesSchema>;

export const artifactFileTicketSchema = z.string().uuid();
export const artifactFileTicketConsumeSchema = z.object({ ticket: artifactFileTicketSchema }).strict();
export type { ArtifactFileTicketMountResult } from "./artifacts.js";
