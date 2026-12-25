/**
 * Maximum composition for artifacts (artifact).
 *
 * ⚠ Note: here artifact means **user artifact** — the documents /
 * markdown etc. published to the user by the script's `artifact.*`; it is not the engine-internal artifact (`RunSettlement.artifact`,
 * the typed output value in `analysis/artifact-types.ts`, which is the top-level return value to the model).
 *
 * Like `report-caps.ts` / `world-read-caps.ts`, this is a module for the same reason: these numbers
 * **are split across the execution sides** — the id count and version count are enforced by the engine core (only it can tell from the journal how many versions an id has,
 * while the byte count and text length are enforced by the driver (only it can read documents and write them into the store). Keeping the modules on one side would let
 * the reader think they are enforced by the same side; and since the numbers are part of the contract on both sides, they must live in a pure package, with names,
 * so that the engine and driver tests assert the same constant rather than a copy each.
 *
 * The overflow strategy is **per member** (error codes: content members (`file` / `markdown`) return
 * a promise, and rejections are caught everywhere; exceeding the limit is a **Node rejection** (`ArtifactTooLarge` /
 * `ArtifactVersionCapExceeded` / `ArtifactCapExceeded`); preset members return void, with no rejection trace.
 * The same limit in that family is failRun. The argument is the same as for world-read / report.
 */

/** The count, size and text limits for artifacts. These numbers are part of the contract (see the top of this module). */
export const ARTIFACT_CAPS = {
  /** The maximum number of distinct artifact ids in a run. */
  maxArtifactsPerRun: 32,
  /** The maximum number of versions a single id can publish (each successful publish by a content member counts as one version). */
  maxVersionsPerArtifact: 16,
  /** The maximum number of bytes for `artifact.file` (same value as PROTOCOL_V4_LIMITS.attachmentMaxBytes). */
  maxFileBytes: 20 * 1024 * 1024,
  /** `artifact.markdown` The maximum number of bytes (UTF-8). */
  maxMarkdownBytes: 256 * 1024,
  /** `opts.title` The maximum number of characters. */
  maxTitleLength: 120,
  /** `opts.description` The maximum number of characters. */
  maxDescriptionLength: 500,
  /** The maximum number of bytes of the prepared spec normalization JSON. */
  maxSpecSerializedBytes: 8 * 1024,
  /** The maximum number of characters for Products id. */
  maxIdLength: 64,
} as const;

/**
 * Legal Products id character set: `[A-Za-z0-9_.-]`; must not be empty.
 *
 * Why is it so short: id is **cross-identity** — the journal's `dwf_node.artifact_id` line, the store's `toolCallId`,
 * v4 query params, and the side board tab key all take it as a key. Any conversion mismatch in any of them
 * becomes a bug; if conversions are handled in four places, there are four answers.
 *
 * Without `g`: with the `g` flag, a `test` regex retains `lastIndex` between calls, so two tests of the same id get different answers.
 */
export const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;
