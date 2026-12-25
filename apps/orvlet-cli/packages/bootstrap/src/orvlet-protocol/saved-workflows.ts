// The workflow is stored by the GUI in the workspace level; there is no session method.
//
// As with skills/referenceCatalog: no sessionId, and every call to the directory — when invoked, the image is missing
// User changes / the model saves the missing SaveWorkflow documents.
// The parsers and serializers come only from @orvlet/core. No frontmatter parsing here, no competing with YAML.
//
// Unified field: all five method params select `scope` (default
// `project`). `global` switches based on the current line
// (`~/.orvlet/workflows/`), while `workspace` is only **the carrier** —
// The handler does not read its path into the global archive. `workflows/move` moves the entire file back to the `workspace` project (only for this time).
import { unlink } from "node:fs/promises";
import { SavedWorkflowMetaSchema, isValidSavedWorkflowName } from "@orvlet/contracts";
import {
  listSavedWorkflows,
  moveSavedWorkflow,
  resolveSavedWorkflow,
  savedWorkflowPath,
  savedWorkflowRoot,
  sha256OfSavedWorkflowSource,
  writeSavedWorkflowWithHistory,
  type SavedWorkflowResolveFailure,
} from "@orvlet/core";
import {
  ORVLET_WORKFLOWS_RUNS_MAX_LIMIT,
  orvletWorkflowsDeleteParamsSchema,
  orvletWorkflowsGetParamsSchema,
  orvletWorkflowsListParamsSchema,
  orvletWorkflowsMoveParamsSchema,
  orvletWorkflowsRunsParamsSchema,
  orvletWorkflowsUpdateMetaParamsSchema,
  type OrvletSavedWorkflowRun,
  type OrvletSavedWorkflowScope,
  type OrvletWorkflowsDeleteResult,
  type OrvletWorkflowsGetResult,
  type OrvletWorkflowsListResult,
  type OrvletWorkflowsMoveResult,
  type OrvletWorkflowsRunsResult,
  type OrvletWorkflowsUpdateMetaResult,
} from "@orvlet/shared";
import type { JournalStorePort } from "@orvlet/dynamic-workflow";
import { artifactsOf } from "../app/dynamic-workflow-run-observation.js";
import {
  resolveDynamicWorkflowJournalStore,
  supportsRunIntrospection,
} from "../app/dynamic-workflow-run-service.js";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

// Missing default `project`: when scope is not given, the old GUI resolves the project block field by field, with the same shape (version tilt).
function scopeOf(params: { scope?: OrvletSavedWorkflowScope }): OrvletSavedWorkflowScope {
  return params.scope ?? "project";
}

export async function listSavedWorkflowsOp(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletWorkflowsListResult> {
  const params = parseParams(orvletWorkflowsListParamsSchema, rawParams);
  const cwd = params.workspace.workspacePath;
  const scope = scopeOf(params);
  // The centered PROJECT group lists only part of this project, the global
  // group lists only part of the global group — **always** passed to scope,
  // never go
  // No variants (two): first-wins sets; global mixed into the project group is hidden, global hidden from the whole group).
  const listed = listSavedWorkflows({ cwd, scope });
  // Deleted directory (even if not returned): the GUI document watches it.
  return {
    workflows: listed.entries,
    invalid: listed.invalid,
    dir: savedWorkflowRoot(cwd, scope).dir,
  };
}

export async function getSavedWorkflowOp(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletWorkflowsGetResult> {
  const params = parseParams(orvletWorkflowsGetParamsSchema, rawParams);
  // Direction of scope: `global` only checks the root, no override — the
  // centered global group will see the overridden project archive.
  const resolved = resolveSavedWorkflow({
    cwd: params.workspace.workspacePath,
    name: params.name,
    scope: scopeOf(params),
  });
  if (!resolved.ok) return toFailure(resolved);
  return {
    ok: true,
    name: resolved.name,
    path: resolved.path,
    scope: resolved.scope,
    meta: resolved.meta,
    script: resolved.script,
    sha256: sha256OfSavedWorkflowSource(resolved.source),
  };
}

/**
 * Only rewrites the metadata at the top of the file: reads back the current script text, and rewrites the whole file as `serialize(newMeta, script)`.
 * Read-modify-write completes in a single call; no three-way merge (the file is small, single, and the user is editing it themselves).
 */
export async function updateSavedWorkflowMetaOp(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletWorkflowsUpdateMetaResult> {
  const params = parseParams(orvletWorkflowsUpdateMetaParamsSchema, rawParams);
  // The shared and contracts meta schema is loosely defined, but the serializers recognize that contracts type; again and again
  // Let the "two sides move" fail here with -32602 rather than write a document that cannot be read.
  const meta = SavedWorkflowMetaSchema.parse(params.meta);
  const resolved = resolveSavedWorkflow({
    cwd: params.workspace.workspacePath,
    name: params.name,
    scope: scopeOf(params),
  });
  if (!resolved.ok) return toFailure(resolved);
  // Through the version history (specs/visual-workflow-editor.md): the replaced file stays restorable.
  const written = await writeSavedWorkflowWithHistory({
    cwd: params.workspace.workspacePath,
    name: resolved.name,
    scope: resolved.scope,
    meta,
    script: resolved.script,
    expectedSha256: sha256OfSavedWorkflowSource(resolved.source),
  });
  if (written.ok) return { ok: true, path: written.path };
  if (written.reason === "conflict") return { ok: false, reason: "read_error", detail: written.detail };
  return written.reason === "not_found"
    ? { ok: false, reason: "not_found" }
    : { ok: false, reason: written.reason, detail: written.detail };
}

/**
 * Remove only by name: `isValidSavedWorkflowName` before the path — this
 * order is the defense line itself that crosses the route
 * (store.ts The same argument), so the agreement does not take the path, nor accepts it `..`. by scope No more to write death roots[0]):
 * `global` Remove the whole line of the same name legacy `.workflow.js` It is another file set of analytics, not in the perspective.
 */
export async function deleteSavedWorkflowOp(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletWorkflowsDeleteResult> {
  const params = parseParams(orvletWorkflowsDeleteParamsSchema, rawParams);
  if (!isValidSavedWorkflowName(params.name)) {
    return { ok: false, reason: "invalid_name" };
  }
  const root = savedWorkflowRoot(params.workspace.workspacePath, scopeOf(params));
  const path = savedWorkflowPath(root, params.name);
  try {
    await unlink(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "not_found" };
    return { ok: false, reason: "read_error", detail: describeError(error) };
  }
  return { ok: true, path };
}

/**
 * Run history scoped by `dwf_run.name` is part of the workflow. Read-only journal: not visible to the center outside any session
 * "submit and return without dropping"—those minor tasks will be refilled next time, and it is not worth tying the hub to a session.
 * If the journal is absent (injected test store, no internal query implementation), return an empty page rather than an error: the center shows "not running yet" accordingly.
 *
 * `project` (missing information: only checks `dwf_run.cwd === workspacePath`); `global`: **not** filtered by cwd, across all projects
 * take the named run history (a global workflow runs in any project, so history crosses cwd); each line returns the `cwd` of the GUI target project.
 */
export async function listSavedWorkflowRunsOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletWorkflowsRunsResult> {
  const params = parseParams(orvletWorkflowsRunsParamsSchema, rawParams);
  const journal = resolveDynamicWorkflowJournalStore(context.deps.sessionStore);
  if (journal === undefined || !supportsRunIntrospection(journal)) return { runs: [] };
  const limit = Math.min(ORVLET_WORKFLOWS_RUNS_MAX_LIMIT, params.limit);
  const global = scopeOf(params) === "global";
  // Take more one**Only for judgment truncated**(run service and v4 The same practice of the event page).
  // The whole variable is saved cwd The word ( journal of cwd Optional = Transition of all projects; Project variations cwd, Not changing by word.
  const rows = journal.listRuns({
    ...(global ? {} : { cwd: params.workspace.workspacePath }),
    limit: limit + 1,
    ...(params.name === undefined ? {} : { name: params.name }),
  });
  const truncated = rows.length > limit;
  const page = truncated ? rows.slice(0, limit) : rows;
  // Product summary: once in each line `listArtifactRows` (journal only
  // when the capacity is present — the absence
  // Full Field absent, Central chips Not to paint.**Only on this page**The price is equal to the size of the page (≤ 50).
  const artifactsByRun = savedWorkflowRunArtifacts(journal, page);
  const runs: OrvletSavedWorkflowRun[] = page.map((row) => ({
    runId: row.runId,
    ...(row.name === undefined ? {} : { name: row.name }),
    status: row.status,
    ...(row.stopReason === undefined ? {} : { stopReason: row.stopReason }),
    createdAt: row.timeCreated,
    updatedAt: row.timeUpdated,
    spentTokens: row.spentTokens,
    ...(row.parentSessionId === undefined ? {} : { parentSessionId: row.parentSessionId }),
    ...(row.toolCallId === undefined ? {} : { toolCallId: row.toolCallId }),
    ...(row.args === undefined ? {} : { args: row.args }),
    // Real-functioning project catalogue: the global variable uses it to each line of item; the project variable is equal to the workspacePath, and harmless.
    ...(row.cwd === undefined ? {} : { cwd: row.cwd }),
    ...(artifactsByRun.get(row.runId) === undefined
      ? {}
      : { artifacts: artifactsByRun.get(row.runId)! }),
  }));
  return { runs, ...(truncated ? { truncated: true } : {}) };
}

/** The center chips Top: A line of painting kind Number of signs (contract) schema of `.max(8)` the same value). */
const SAVED_WORKFLOW_RUN_ARTIFACTS_LIMIT = 8;

/**
 * One page run to → each line**User Product**The summary.
 *
 * ⚠ The term: here artifact It is a script `artifact.*` Published to the user to see the output, not the upper layer of the script’s return value
 * (The engine inside `RunSettlement.artifact`).
 *
 * The number {@link artifactsOf}: With a quick picture / `GetWorkflowRun` **The same rule**(Only receiving completed and the
 * same id By the upgrade version, the upper field to get the latest version), the center itself will write the same one again run The product is in the center and side board
 * It looks different.`listArtifactRows` Not on the engine port, so the capacity detects in `artifactsOf` Internal completion:
 * The absence ⇒ Not every line gets a piece ⇒ The whole field is absent (Old) CLI / Injection Testing store No change from word to word).
 *
 * The parts run not in the table — the calling party, according to this,
 * leaves the whole field absent, instead of sending a empty number group.
 */
function savedWorkflowRunArtifacts(
  journal: JournalStorePort,
  page: readonly { runId: string }[],
): Map<string, OrvletSavedWorkflowRun["artifacts"]> {
  const byRun = new Map<string, OrvletSavedWorkflowRun["artifacts"]>();
  for (const row of page) {
    const { artifacts } = artifactsOf(row.runId, journal);
    if (artifacts === undefined || artifacts.length === 0) continue;
    byRun.set(
      row.runId,
      artifacts.slice(0, SAVED_WORKFLOW_RUN_ARTIFACTS_LIMIT).map((artifact) => ({
        id: artifact.id,
        kind: artifact.kind,
        ...(artifact.title === undefined ? {} : { title: artifact.title }),
        version: artifact.version,
        ...(artifact.contentType === undefined ? {} : { contentType: artifact.contentType }),
      })),
    );
  }
  return byRun;
}

/**
 * Transfer the same name file to the entire plane `workspace` Project Root (only this: Project)→The overall situation is the model’s summary “up to the overall situation”, not the transfer of documents)
 * (frontmatter not existing scope), Not covered (the goal has existed, refusal, unchanged) 7). The name is the path after the preceding.
 * `workspace` Both the carrier and the target project: core According to it cwd with the aircraft home count two roots.
 */
export async function moveSavedWorkflowOp(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletWorkflowsMoveResult> {
  const params = parseParams(orvletWorkflowsMoveParamsSchema, rawParams);
  const result = moveSavedWorkflow({ cwd: params.workspace.workspacePath, name: params.name });
  if (result.ok) {
    return { ok: true, from: result.from, to: result.to };
  }
  // core The failure branch and agreement result by word; path / detail It is the case when it comes to the absence (the absence).
  switch (result.reason) {
    case "invalid_name":
      return { ok: false, reason: "invalid_name", detail: result.detail };
    case "not_found":
      return { ok: false, reason: "not_found" };
    case "target_exists":
      return { ok: false, reason: "target_exists", path: result.path };
    case "read_error":
    case "write_error":
      return { ok: false, reason: result.reason, path: result.path, detail: result.detail };
  }
}

function toFailure(failure: SavedWorkflowResolveFailure) {
  switch (failure.reason) {
    case "invalid_name":
      return { ok: false as const, reason: failure.reason, detail: failure.detail };
    case "not_found":
      return { ok: false as const, reason: failure.reason };
    case "parse_error":
    case "read_error":
      return { ok: false as const, reason: failure.reason, detail: failure.detail };
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
