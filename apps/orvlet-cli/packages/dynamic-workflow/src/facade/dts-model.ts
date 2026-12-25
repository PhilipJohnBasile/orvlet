/** Typed decisions with the task's model (specs/typed-decisions.md). Production facade only. */
export const FACADE_MODEL_SEGMENT = String.raw`
/** The closed set a decision picks from. */
declare type DecisionOptions =
  | { type: "enum"; values: unknown[] }
  | { type: "boolean" }
  | { type: "integer"; minimum: number; maximum: number }
  | { type: "number"; minimum: number; maximum: number; step: number };

/**
 * One typed decision with the task's current model, through whatever provider it uses.
 * Journaled: a resumed run replays the recorded decision instead of asking again.
 */
declare const model: {
  /**
   * Ask the model to pick exactly one option (2 to 64). The reply is checked exactly: an
   * answer that is not one of the options rejects (catchably) and is never retried for you.
   * images are workspace-relative paths of PNG, JPEG, GIF or WebP files (at most 4, 5 MiB
   * each), sent only when the model accepts images; otherwise the call rejects.
   */
  decide<T = unknown>(request: {
    question: string;
    options: DecisionOptions;
    context?: string;
    images?: string[];
  }): Promise<{ choice: T; index: number }>;
  /**
   * Classify text, or a conversation of at most 64 turns, under a policy file of this workspace
   * (JSON, schema "orvlet.content-policy/1": id, version, title, instructions, 2 to 16 labels).
   * The answer is a policy label with "high" or "low" confidence, or "needs-review". Resolves the
   * reviewable record (policy id, version and digest, model, content hash); outcome "needs_review"
   * for low confidence or needs-review, "failed" when the model gave no valid answer. Never grants
   * tools or changes settings. Journaled like decide.
   */
  classify(request:
    | { policy: string; text: string }
    | { policy: string; conversation: Array<{ role: "user" | "assistant"; text: string }> }): Promise<{
    schema: "orvlet.policy-decision/1";
    policy: { id: string; version: string; digest: string };
    outcome: "labelled" | "needs_review" | "failed";
    label?: string;
    confidence?: "high" | "low";
    model?: { providerId: string; modelId: string };
    failure?: { code: string; message: string };
    content: { kind: "text" | "conversation"; sha256: string; characters: number; turns?: number };
    decidedAt: string;
  }>;
};
`;

/** WebFetch call receipts of this run's actors (specs/dynamic-workflows.md). Production facade only. */
export const FACADE_WEB_SEGMENT = String.raw`
/** One WebFetch call an actor of this run made, as the page was actually returned. */
declare interface WebFetchReceipt {
  /** The actor that made the call (its name, or "" for an anonymous actor). */
  actor: string;
  /** The URL the call asked for, exactly as the actor gave it. */
  url: string;
  /** The URL the content came from after same-host redirects. */
  finalUrl: string;
  /** HTTP status of the final response. */
  status: number;
  /** True only when page content was returned (2xx). */
  ok: boolean;
  /** The extracted page text (Markdown) WebFetch read, not the summary the actor saw; "" unless ok. At most 64K characters. */
  text: string;
  /** True when the page text was longer than the receipt keeps. */
  truncated: boolean;
}

/**
 * Receipts of the web pages this run's actors fetched. Use them to check provenance in code: a URL an
 * actor cites but never fetched successfully, or a quote that is not in the page text, is not evidence.
 * Journaled: a resumed run sees the receipts recorded the first time. Receipts live in the app's memory
 * only; after the app restarts, calls made before it are missing (fail closed: treat them as unfetched).
 */
declare const web: {
  fetchReceipts(): Promise<WebFetchReceipt[]>;
};
`;
