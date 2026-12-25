// ============================================================
// Model Catalog Port - Read-only snapshot of the modeled host's boundary
// ============================================================
// It exists for one reason: the tool layer resolves the model name the user typed (for example
// "qwen3-coder:30b") into a sub-agent model once per workflow run. The host only exposes which
// provider models exist; the resolution itself stays in core (pure functions, no I/O).
//
// intentionally **synchronous, no I/O**: call sites for the `resolveInput` and `ListModels` handlers don't have to be async
// without waiting on the network to list a table; the host side just reads a recorded view in memory.

/** A model entry in the catalog (a provider × model combination). */
export interface ModelCatalogEntry {
  hybridBackend?: "local" | "hosted";
  providerId: string;
  modelId: string;
  /** A human-readable provider name; absent when the registration does not provide one (falls back to reading `providerId`). */
  providerLabel?: string;
  /** The models supported by the registry argument (`$level`). A legal value that is not a model is an **empty group**, not an absence. */
  reasoningLevels: string[];
  /** The registry's default entry; `reasoningLevels` may be absent. */
  defaultReasoningLevel?: string;
  contextWindow?: number;
  /** Whether this entry is the session's current selection (provider + model). At most one is true across the whole table. */
  current: boolean;
  /** Reasons it is not selected (keys not configured, strategies disabled, etc.); the option may be absent. */
  disabledReason?: string;
  /**
   * True when the model's provider declares how its runtime accepts a per-session prompt cache key
   * (`api.promptCacheKey`, specs/provider-neutral-models.md "Prompt cache keys"); absent otherwise.
   */
  acceptsPromptCacheKey?: boolean;
  /** Configured image-capable model on this Mac, excluding endpoints marked as cloud forwarding. */
  localVision?: boolean;
  /** Same local privacy boundary, with native video input declared by the provider. */
  localVideo?: boolean;
  /** Registry revision invalidates derived descriptions after provider configuration changes. */
  localVisionRevision?: number;
}

export interface ModelCatalogPort {
  /**
   * List the currently available models.
   *
   * **Each call must read the live view of the registry**, never return copies frozen at construction time: providers can be
   * changed at runtime (a stale provider registry...). The lesson: the child agent held the parent's session when it was built;
   * a stale catalog will let the analysis choose a model that no longer exists, and the failure will surface in the sub-agent,
   * exploding the first time it runs—far from the user's confirmation.
   */
  listModels(): ModelCatalogEntry[];
}
