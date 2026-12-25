// GenerateMedia (specs/media-creation-jobs.md). The protocol host implements this port per session
// by asking the owning Host, which runs one media job on a local route and retains the result in
// the workspace under .orvlet/media/<jobId>/.

export interface MediaGenerationPortResult {
  jobId: string;
  routeId: string;
  model: string;
  artifacts: { path: string; mime: string; bytes: number; sha256: string }[];
}

/** Thrown when the Host offers no media generation, so the tool can say so instead of failing. */
export class MediaGenerationUnavailableError extends Error {
  constructor(message = "Media generation is not available on this Orvlet host.") {
    super(message);
    this.name = "MediaGenerationUnavailableError";
  }
}

export interface MediaGenerationPort {
  generate(input: {
    sessionId: string;
    prompt: string;
    modality: "image" | "audio" | "music" | "video" | "model3d";
    routeId?: string;
    count?: number;
    durationSeconds?: number;
    settings?: Record<string, string | number | boolean>;
    /** A reference image read after its own Read permission was admitted. */
    reference?: { name: string; bytes: Uint8Array };
    abortSignal?: AbortSignal;
  }): Promise<MediaGenerationPortResult>;
}
