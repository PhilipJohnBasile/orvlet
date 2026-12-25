// ============================================================
// ScamReviewVisionPort — local vision transcription for scam_review
// (specs/scam-review.md, parity row 1523). The screenshot never leaves this Mac: the
// runtime transcribes it with a configured local vision model and returns plain text.
// ============================================================

export interface ScamReviewVisionRequest {
  /** Image media type, for example "image/png". */
  mediaType: string;
  /** `data:<mediaType>;base64,...` form of the screenshot pixels. */
  dataUrl: string;
  /** The task's selected model; preferred for the transcription when it is a local image-capable model. */
  preferredModel?: { providerId: string; modelId: string };
}

export type ScamReviewVisionResult =
  | { ok: true; text: string; modelId: string }
  | {
      ok: false;
      reason: "no_local_vision" | "failed" | "timeout" | "illegible";
      message: string;
    };

export interface ScamReviewVisionPort {
  /**
   * One transcription request to a local vision model: no tools, temperature 0, bounded
   * output and time. Cancelling the tool's turn abandons the request through the signal.
   */
  transcribeImage(
    request: ScamReviewVisionRequest,
    options?: { abortSignal?: AbortSignal },
  ): Promise<ScamReviewVisionResult>;
}
