/**
 * The **user artifacts** of a workflow run are projected to the model side in one shared format in three places:
 * the completion notification's `<artifacts>` block (background-tasks.ts), the loaded `artifacts[]` in the manifest (see above),
 * and the text `<artifacts>` side of the `GetWorkflowRun` model (handlers/get-workflow-run.ts).
 *
 * ⚠ Terminology: in this document, artifact means **something published to the user by the script's `artifact.*`**
 * to the user — a document, a section of markdown, or a `report`-labeled image / table / metric /
 * and it is **two different things** from `serializeWorkflowArtifact` in `workflow-artifact.ts`:
 * that artifact is the script's upper-layer return value (in the engine's `RunSettlement.artifact`), which the model sees.
 * Both appear at the same time in the completion notification (`<result>` and `<artifacts>`), and the documents are deliberately kept separate.
 *
 * Why the format is written only once: the three readers are the same model, and format divergence would make it think the artifacts in the notification and the
 * artifacts from `GetWorkflowRun` are two different sets of things.
 */

/** Everything an artifact needs on the model side. The three entry points have different shapes and are unified into this structure. */
interface PublishedArtifactSummary {
  id: string;
  kind: string;
  version: number;
  title?: string;
  contentType?: string;
  /** The byte count of the artifact's (file / markdown) latest version. Preset cards have no byte count. */
  bytes?: number;
  /** Number of `report`-labeled items the preset received (data count). Content artifacts are always 0. */
  itemCount?: number;
  /** Run delivery: put it at the head of the list, ahead of `primary`. */
  primary?: true;
  /** The only sentence delivered to the manifest: render the completion card onto the same line as the text. */
  description?: string;
}

/** The manifest's delivered `description` bound (`ARTIFACT_CAPS.maxDescriptionLength`, the same value shared with zod). */
const WORKFLOW_ARTIFACT_DESCRIPTION_MAX_CHARS = 500;

/**
 * Delivered items go first; the rest keep their original order (stable order). All three lists pass through this step first, so upstream cannot truncate the delivered items.
 * The `artifactsOf` output is already ordered; ordering again here provides a snapshot for the notification path (they read the projected order).
 */
function primaryFirst<T extends { primary?: true }>(artifacts: readonly T[]): T[] {
  return [...artifacts].sort(
    (left, right) => Number(right.primary === true) - Number(left.primary === true),
  );
}

/** Complete notification `<artifacts>` is at most a few lines. The load cap (≤ 8) is intentionally equal to the number of text lines. */
export const WORKFLOW_ARTIFACTS_NOTIFICATION_MAX_LINES = 8;
/** `GetWorkflowRun`'s `<artifacts>` cap (max 32 = the upper bound of `ARTIFACT_CAPS` per run). */
export const WORKFLOW_ARTIFACTS_INTROSPECTION_MAX_LINES = 32;
/** manifest title cap (`ARTIFACT_CAPS.maxTitleLength`, shared with the same value in zod). */
const WORKFLOW_ARTIFACT_TITLE_MAX_CHARS = 120;
/** id cap (`ARTIFACT_CAPS.maxIdLength`, shared with the same value in zod). */
const WORKFLOW_ARTIFACT_ID_MAX_CHARS = 64;
/** contentType cap (shared with the same value in zod; MIME has no legal form that long). */
const WORKFLOW_ARTIFACT_CONTENT_TYPE_MAX_CHARS = 255;

/** The four members of the preset labels: they have no bytes, so the label reports the count instead. */
const PRESET_ARTIFACT_KINDS: ReadonlySet<string> = new Set(["chart", "table", "metrics", "board"]);

/**
 * One artifact → one line: `- {id} ({kind}, v{version}, {contentType}, {bytes} bytes): {title}`.
 *
 * Omit missing fields instead of leaving an empty slot — `(file, v2, , : )` reads as broken data. For preset labels, the display is
 * changed to `{n} items`: an image's "size" is its number of points, and byte count is meaningless for it (it has no bytes at all).
 * `title` is omitted rather than faked (the facade assumes the title is the id, a repetition that adds no information).
 *
 * Intentionally **does not give `uri`**: the model cannot read the tool-artifact store. The content comes from `GetWorkflowRun`, or
 * sub-agents read the original path in the workspace.
 */
export function formatPublishedArtifactLine(artifact: PublishedArtifactSummary): string {
  // `primary` close to the type: `- report (markdown, primary, v2, …)` — the model according to it knows which one should be delivered first to the user.
  const parts = artifact.primary === true ? [artifact.kind, "primary"] : [artifact.kind];
  parts.push(`v${artifact.version}`);
  if (artifact.contentType !== undefined && artifact.contentType.length > 0) {
    parts.push(artifact.contentType);
  }
  if (PRESET_ARTIFACT_KINDS.has(artifact.kind)) {
    if (artifact.itemCount !== undefined) {
      parts.push(`${artifact.itemCount} item${artifact.itemCount === 1 ? "" : "s"}`);
    }
  } else if (artifact.bytes !== undefined) {
    parts.push(`${artifact.bytes} bytes`);
  }
  const head = `- ${artifact.id} (${parts.join(", ")})`;
  const title = artifact.title?.trim();
  return title === undefined || title.length === 0 ? head : `${head}: ${title}`;
}

/** `<artifacts count shown>` Three things that are needed, and `<reports>` that section is similar. */
interface WorkflowArtifactsNotificationSection {
  /** **The real total number**(Not the listed number). */
  count: number;
  /** The actual number of lines listed; less than count The list is local. */
  shown: number;
  preview: string;
}

/**
 * List of products → Complete the notification / `GetWorkflowRun` of `<artifacts>` and one section.
 *
 * and `<reports>` The same rules:`count` The real number is the total number`count ≠ shown` The list is local, full run id
 * The signal is available when the part returns `undefined`, the calling party has left the whole absence — no one empty `<artifacts>`.
 */
export function buildWorkflowArtifactsNotificationSection(
  artifacts: readonly PublishedArtifactSummary[] | undefined,
  maxLines: number,
): WorkflowArtifactsNotificationSection | undefined {
  if (artifacts === undefined || artifacts.length === 0) return undefined;
  const lines = primaryFirst(artifacts).slice(0, maxLines).map(formatPublishedArtifactLine);
  return { count: artifacts.length, shown: lines.length, preview: lines.join("\n") };
}

/** manifest The load (`WorkflowNotificationMeta.artifacts`)One of them. shared of zod The same group of world. */
interface WorkflowArtifactManifestEntry {
  id: string;
  kind: "file" | "markdown" | "chart" | "table" | "metrics" | "board";
  title?: string;
  version: number;
  contentType?: string;
  primary?: true;
  /** only when `primary` on the item (complete the delivery of the card to it; the rest chip It is not necessary and not necessary.) */
  description?: string;
}

/**
 * manifest The load `artifacts` and `artifactsTruncated`.
 *
 * With that section above**different sources**: GUI Turn each item into one chip (The symbol + Shortly title), The load belt is
 * Structured field instead of a spelled line; `bytes` / `itemCount` do not deliberately carry — chip you can’t put it up, open the side
 * See all. cuts in**Before construction**Completed: Carrying turnHeader row Going to the deal, the overworld will let the entire stock fall zod to reject.
 *
 * `kind` Not in the six literary quantities of the article is thrown (not guessing, not becoming one): an unknown type of article chip in GUI No above
 * The icon can be painted, and leaving it will make the entire load zod Receive and bring the rest chip Disappear together.
 *
 * Return of parts `undefined`, The calling party, according to this, laid the two fields together absent.
 */
export function buildWorkflowArtifactsManifestSection(
  artifacts: readonly PublishedArtifactSummary[] | undefined,
): { artifacts: WorkflowArtifactManifestEntry[]; artifactsTruncated?: true } | undefined {
  if (artifacts === undefined || artifacts.length === 0) return undefined;
  const entries: WorkflowArtifactManifestEntry[] = [];
  // List of advanced deliveries: 8 The upper world will never cut it.
  for (const artifact of primaryFirst(artifacts)) {
    if (entries.length >= WORKFLOW_ARTIFACTS_NOTIFICATION_MAX_LINES) break;
    const kind = manifestArtifactKind(artifact.kind);
    // id is chip the identity key, short, is to create a product that does not exist — overworld can only be lost, with the unknown kind the same rules.
    // Reject invalid artifact payloads through Zod validation rather than retaining corrupted entries.
    if (kind === undefined || artifact.id.length === 0) continue;
    if (artifact.id.length > WORKFLOW_ARTIFACT_ID_MAX_CHARS) continue;
    // The version is chip One of the locations, shared of zod Require the correct number; the incorrect number loses the same whole number.
    if (!Number.isInteger(artifact.version) || artifact.version < 1) continue;
    const title = artifact.title?.trim();
    // contentType Only chip On the decoration, the overworld loses this key rather than the whole.
    const contentType =
      artifact.contentType !== undefined &&
      artifact.contentType.length <= WORKFLOW_ARTIFACT_CONTENT_TYPE_MAX_CHARS
        ? artifact.contentType
        : undefined;
    const description = artifact.primary === true ? artifact.description?.trim() : undefined;
    entries.push({
      id: artifact.id,
      kind,
      ...(title === undefined || title.length === 0
        ? {}
        : { title: title.slice(0, WORKFLOW_ARTIFACT_TITLE_MAX_CHARS) }),
      version: artifact.version,
      ...(contentType === undefined ? {} : { contentType }),
      ...(artifact.primary === true ? { primary: true as const } : {}),
      ...(description === undefined || description.length === 0
        ? {}
        : { description: description.slice(0, WORKFLOW_ARTIFACT_DESCRIPTION_MAX_CHARS) }),
    });
  }
  if (entries.length === 0) return undefined;
  // Indicates when artifacts have been truncated or filtered out of the summary view.
  const truncated = entries.length < artifacts.length;
  return { artifacts: entries, ...(truncated ? { artifactsTruncated: true as const } : {}) };
}

const MANIFEST_ARTIFACT_KINDS: readonly WorkflowArtifactManifestEntry["kind"][] = [
  "file",
  "markdown",
  "chart",
  "table",
  "metrics",
  "board",
];

function manifestArtifactKind(kind: string): WorkflowArtifactManifestEntry["kind"] | undefined {
  return MANIFEST_ARTIFACT_KINDS.find((known) => known === kind);
}

/**
 * Imagine quickly / Port Details of Products → Form of this module.`bytes` Only on the version item (the top of the port does not deliberately carry it),
 * So from **the latest version** take — that is the version that the list is to describe.
 *
 * Form-sample defensive check: entering through package (port realization, or a cold recovery line), a bad item should not leave the whole set
 * Untold, the whole of the unformed is gone.
 */
export function toPublishedArtifactSummaries(
  value: unknown,
): PublishedArtifactSummary[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const summaries: PublishedArtifactSummary[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id : undefined;
    const kind = typeof record.kind === "string" ? record.kind : undefined;
    const version = typeof record.version === "number" ? record.version : undefined;
    if (id === undefined || kind === undefined || version === undefined) continue;
    const versions = Array.isArray(record.versions) ? record.versions : undefined;
    const latest = versions?.[versions.length - 1];
    const bytes =
      latest !== null &&
      typeof latest === "object" &&
      typeof (latest as Record<string, unknown>).bytes === "number"
        ? ((latest as Record<string, unknown>).bytes as number)
        : undefined;
    summaries.push({
      id,
      kind,
      version,
      ...(typeof record.title === "string" ? { title: record.title } : {}),
      ...(typeof record.contentType === "string" ? { contentType: record.contentType } : {}),
      ...(bytes === undefined ? {} : { bytes }),
      ...(typeof record.itemCount === "number" ? { itemCount: record.itemCount } : {}),
      ...(record.primary === true ? { primary: true as const } : {}),
      ...(typeof record.description === "string" ? { description: record.description } : {}),
    });
  }
  return summaries.length === 0 ? undefined : summaries;
}
