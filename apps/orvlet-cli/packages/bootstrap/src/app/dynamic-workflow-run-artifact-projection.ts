// ============================================================
// Dynamic Workflow Run: presentation of the user's products (journal to → port artifacts)
// ============================================================
// dynamic-workflow-run-observation.ts reached the oxlint max-lines limit (400), so this whole section was extracted
// Product additions ({@link artifactsOf} with its private decoder) were moved to this file. The observation layer still re-exports it, so the four
// calling points (Fort Photo) / getRunDetail / listArtifacts / saved-workflows therefore do not need to change a line.
//
// ⚠ Terminology: here artifact means a script's `artifact.*` **published to the user-visible products** (journal
// `kind = "artifact"` is not the engine's `RunSettlement.artifact` (the value returned at the top of the script, on the port
// Called `output` / `result`). The same word has two meanings.

import type { DwfRunIntrospectionQueries } from "@orvlet/adapters/storage";
import type {
  DynamicWorkflowRunArtifact,
  DynamicWorkflowRunArtifactKind,
  DynamicWorkflowRunArtifactVersion,
} from "@orvlet/contracts";
import type { JournalStorePort, NodeRecord } from "@orvlet/dynamic-workflow";

/**
 * The final shape of `artifacts` on `getRunDetail`: the **user-facing product**.
 *
 * ⚠ Terminology: here artifact is a script `artifact.*` published to the user (journal `kind = "artifact"`),
 * and **not** the engine-internal `RunSettlement.artifact` (the latter reverses the value; the port calls it `output` /
 * `result`). One word, two meanings.
 *
 * Sourcing and observation follow the same rules as `reportsOf` — journal's version history is **authoritative** (the memory-only
 * `workflowRuns.artifacts` projection only has the latest version's metadata; cold recovery is empty), and failed / cancelled runs
 * also deliver the products they have published (a dead run at step 12 still delivers its artifacts).
 *
 * `listArtifactRows` is not in the engine's {@link JournalStorePort}; the engine never lists or aggregates, so the room rules are
 * **capability detection**: absence means the whole field is absent, not an error — injected test stores that do not implement the internal survey
 * must still remain fully available.
 *
 * Association rules:
 *   - Only accepted `completed` publish ids are received; not counting the version number and counting it into the version
 *     history would make it version 3 "in" the UI, indicating a byte that never existed.
 *   - Same ids are ordered by `version`; `title` / `contentType` / `sourcePath` / `spec` etc. are promoted
 *     to the top as **the latest version's** values, so consumers interested only in current state do not have to traverse versions.
 *   - `itemCount` = the number of lines tagged `report` that hit this id (the pre-sign data count, also the UI update signal).
 *     Content of product 0.
 *
 * `nodes` is the caller's already-in-hand node list (shared with this function's report when calling `listNodes` on the same route at the same time);
 * when part is absent, the whole field is absent — an empty array reads as "runs out but produces nothing", while absence means "this run
 * has no product concept."
 */
export function artifactsOf(
  runId: string,
  journal: JournalStorePort,
  nodes?: readonly NodeRecord[],
): { artifacts?: readonly DynamicWorkflowRunArtifact[] } {
  const candidate = journal as Partial<DwfRunIntrospectionQueries>;
  if (typeof candidate.listArtifactRows !== "function") return {};
  const rows = candidate.listArtifactRows(runId);
  if (rows.length === 0) return {};

  // id → accumulator version. Insertion order = first-appearance order, per the `artifacts` port contract.
  const byId = new Map<
    string,
    { kind: DynamicWorkflowRunArtifactKind; versions: DynamicWorkflowRunArtifactVersion[] }
  >();
  for (const row of rows) {
    if (row.status !== "completed") continue;
    const record = row.result;
    if (record === null || typeof record !== "object") continue;
    const version = artifactVersionOf(record as Record<string, unknown>);
    if (version === undefined) continue;
    const id =
      typeof row.artifactId === "string" && row.artifactId.length > 0
        ? row.artifactId
        : stringField(record as Record<string, unknown>, "id");
    const kind = artifactKindOf((record as Record<string, unknown>).kind);
    if (id === undefined || kind === undefined) continue;
    const bucket = byId.get(id);
    if (bucket === undefined) byId.set(id, { kind, versions: [version] });
    else bucket.versions.push(version);
  }
  if (byId.size === 0) return {};

  // The label count is only **a preset hint**: the field table's `itemCount` starts at 0, while `listNodes`
  // A full page. One page holds 50 lines, each line calling this function once; this short route is the only block on that route.
  const needsTally = [...byId.values()].some((bucket) => PRESET_ARTIFACT_KINDS.has(bucket.kind));
  const itemCounts = needsTally ? tagItemCounts(nodes ?? journal.listNodes(runId)) : undefined;
  const artifacts = [...byId].map(([id, bucket]) => {
    const versions = [...bucket.versions].sort((left, right) => left.version - right.version);
    // The latest version = the largest version bucket. It cannot be empty (there is at least one when building).
    const latest = versions[versions.length - 1]!;
    // The flag is close to id (the engine guarantees the upcoming version); any version is attached — the old CLI drop line has no key.
    const primary = versions.some((version) => version.primary === true);
    return {
      id,
      kind: bucket.kind,
      ...(latest.title === undefined ? {} : { title: latest.title }),
      ...(latest.description === undefined ? {} : { description: latest.description }),
      ...(latest.contentType === undefined ? {} : { contentType: latest.contentType }),
      ...(latest.sourcePath === undefined ? {} : { sourcePath: latest.sourcePath }),
      ...(latest.spec === undefined ? {} : { spec: latest.spec }),
      version: latest.version,
      versions,
      itemCount: itemCounts?.get(id) ?? 0,
      ...(primary ? { primary: true as const } : {}),
    } satisfies DynamicWorkflowRunArtifact;
  });
  // Delivery comes first; the rest keeps the first release order:
  // Order here once, take a picture / GetWorkflowRun / The center / v4 The query is read from here, and no one above the world can cut it.
  // `Array.prototype.sort` in ES2019 Stable and so not primary The relative order between them is unmoving.
  artifacts.sort((left, right) => Number(right.primary === true) - Number(left.primary === true));
  return { artifacts };
}

/** Tagged report by the id the number (`kind = "report" ∧ artifact_id = ?` — the number of data on the label). */
function tagItemCounts(nodes: readonly NodeRecord[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    if (node.kind !== "report" || node.artifactId === undefined) continue;
    counts.set(node.artifactId, (counts.get(node.artifactId) ?? 0) + 1);
  }
  return counts;
}

const ARTIFACT_KINDS: ReadonlySet<string> = new Set<DynamicWorkflowRunArtifactKind>([
  "file",
  "markdown",
  "chart",
  "table",
  "metrics",
  "board",
]);

/** Four members of the pre-set label: Only they will be labeled `report` Data, content of the product `itemCount` by HEN 0. */
const PRESET_ARTIFACT_KINDS: ReadonlySet<string> = new Set<DynamicWorkflowRunArtifactKind>([
  "chart",
  "table",
  "metrics",
  "board",
]);

function artifactKindOf(value: unknown): DynamicWorkflowRunArtifactKind | undefined {
  return typeof value === "string" && ARTIFACT_KINDS.has(value)
    ? (value as DynamicWorkflowRunArtifactKind)
    : undefined;
}

/**
 * `dwf_node.result_json` on `ArtifactVersionRecord` → The port’s version item. line shape comes from the engine and
 * driver, But it passed once JSON It may come from the older ones CLI, So each field is defensive shortened:`version`
 * Not the full number is left on the whole line (a version without the version number in the UI I can’t read or locate the bits.)
 */
function artifactVersionOf(
  record: Record<string, unknown>,
): DynamicWorkflowRunArtifactVersion | undefined {
  const version = record.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return undefined;
  const bytes = record.bytes;
  // driver The continuous writing `publishedAt`, The type of engine is optional. when absent 0 Not to be lost:
  // A product without a time-take is still visible, and losing it will leave the version number in the UI A hole is up.
  const publishedAt = typeof record.publishedAt === "number" ? record.publishedAt : 0;
  const title = stringField(record, "title");
  const description = stringField(record, "description");
  const contentType = stringField(record, "contentType");
  const uri = stringField(record, "uri");
  const sourcePath = stringField(record, "sourcePath");
  return {
    version,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(contentType === undefined ? {} : { contentType }),
    ...(typeof bytes === "number" && Number.isFinite(bytes) ? { bytes } : {}),
    ...(uri === undefined ? {} : { uri }),
    ...(sourcePath === undefined ? {} : { sourcePath }),
    ...(record.spec === undefined ? {} : { spec: record.spec }),
    publishedAt,
    ...(record.primary === true ? { primary: true as const } : {}),
  };
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}
