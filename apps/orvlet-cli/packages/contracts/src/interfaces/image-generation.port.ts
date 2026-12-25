// GenerateImage (specs/orvlet-engine-images.md). The protocol host implements this port per session
// by asking the owning Host, which generates with this Mac's Orvlet Engine and the image model
// chosen in settings. The port returns the PNG; the tool writes it.

export interface ImageGenerationPortResult {
  png: Uint8Array;
  width: number;
  height: number;
  seed: number;
  steps: number;
  model: string;
  seconds: number;
  /** The ControlNet that conditioned the image, as the engine reports it. */
  control?: { model: string; type: "canny" | "lineart" | "depth" | "pose"; scale: number };
  /** The retained conditioning manifest on the Host (specs/media-conditioning-row1572.md). */
  conditioning?: { profileId: string; manifestPath: string };
}

/** Thrown when the Host offers no image generation, so the tool can say so instead of failing. */
export class ImageGenerationUnavailableError extends Error {
  constructor(message = "Image generation is not available on this Orvlet host.") {
    super(message);
    this.name = "ImageGenerationUnavailableError";
  }
}

export interface ImageGenerationPort {
  generate(input: {
    sessionId: string;
    prompt: string;
    /** Optional PNG bytes read after the source path's Read permission is admitted. */
    sourcePng?: Uint8Array;
    /** Optional PNG mask bytes read after the mask path's independent Read permission is admitted. */
    maskPng?: Uint8Array;
    /** `transparent` asks for the subject with its plain background removed (alpha PNG). */
    background?: "transparent";
    size?: string;
    steps?: number;
    seed?: number;
    strength?: number;
    /** Optional ControlNet condition PNG, read after the control path's own Read permission. */
    control?: { png: Uint8Array; type: "canny" | "lineart" | "depth" | "pose"; model?: string; scale?: number };
    abortSignal?: AbortSignal;
  }): Promise<ImageGenerationPortResult>;
}
