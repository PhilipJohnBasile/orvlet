// How a file artifact is mounted and refreshed (specs/artifacts.md, specs/design-canvas.md). The
// artifact pane runs live artifacts; the design canvas board shows them without the live bridge.
import type { LiveArtifactDeclaration } from "@orvlet/shared/live-artifacts";

export interface FileArtifactOptions {
  /** Mount a version that declares live capabilities with the live bridge (default true). */
  live?: boolean;
  /** How often the file is checked for changes while shown (default 1.5 s). */
  pollIntervalMs?: number;
}

export const DEFAULT_FILE_ARTIFACT_POLL_MS = 1_500;

/** The `live` mount option for a version: only when it declares capabilities and live is allowed. */
export function liveMountOption(
  declaration: LiveArtifactDeclaration | null,
  artifactId: string,
  options: FileArtifactOptions | undefined,
): { live: { artifactId: string } } | Record<string, never> {
  return declaration && options?.live !== false ? { live: { artifactId } } : {};
}
