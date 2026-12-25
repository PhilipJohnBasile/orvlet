// Non-secret on-disk policy shared by the Host encryption owner and Main's cache admission.
import { z } from "zod";

export const ARTIFACT_ENCRYPTION_MARKER_FILE = "artifact-encryption.json";
export const artifactEncryptionMarkerSchema = z.object({
  schemaVersion: z.literal(1),
  mode: z.enum(["plaintext", "encrypted"]),
  scopes: z.object({ artifacts: z.boolean(), reviewComments: z.boolean() }).strict(),
  keyId: z.string().regex(/^[0-9a-f]{16}$/u).optional(),
  conversion: z.object({
    reason: z.enum(["encrypt", "decrypt", "rotate"]),
    startedAt: z.number().int().nonnegative(),
    lastError: z.string().max(2_000).optional(),
  }).strict().optional(),
  updatedAt: z.number().int().nonnegative(),
}).strict();
export type ArtifactEncryptionMarker = z.infer<typeof artifactEncryptionMarkerSchema>;
export const DEFAULT_ARTIFACT_ENCRYPTION_MARKER: ArtifactEncryptionMarker = {
  schemaVersion: 1, mode: "plaintext", scopes: { artifacts: false, reviewComments: false }, updatedAt: 0,
};
export function markerEncryptsScope(marker: ArtifactEncryptionMarker, scope: "artifacts" | "reviewComments"): boolean {
  return marker.mode === "encrypted" && Boolean(marker.keyId) && marker.scopes[scope];
}
