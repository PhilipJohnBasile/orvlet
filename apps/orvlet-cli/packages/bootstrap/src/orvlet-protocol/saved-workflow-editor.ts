// Visual workflow editor methods (specs/visual-workflow-editor.md). Workspace level, no session, like
// the other `workflows/*` methods. They check and write saved-workflow files; none of them starts a
// run, answers an approval or touches automations. A run still starts only through the saved-workflow
// start command and the existing permission flow.
import {
  checkSavedWorkflowScript,
  listSavedWorkflowVersions,
  readSavedWorkflowVersion,
  restoreSavedWorkflowVersion,
  writeSavedWorkflowWithHistory,
  type SavedWorkflowWriteResult,
} from "@orvlet/core";
import { SavedWorkflowMetaSchema } from "@orvlet/contracts";
import {
  orvletWorkflowsCheckParamsSchema,
  orvletWorkflowsGetVersionParamsSchema,
  orvletWorkflowsRestoreVersionParamsSchema,
  orvletWorkflowsSaveParamsSchema,
  orvletWorkflowsVersionsParamsSchema,
  type OrvletWorkflowsCheckResult,
  type OrvletWorkflowsGetVersionResult,
  type OrvletWorkflowsRestoreVersionResult,
  type OrvletWorkflowsSaveResult,
  type OrvletWorkflowsVersionsResult,
} from "@orvlet/shared";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

export async function checkSavedWorkflowScriptOp(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletWorkflowsCheckResult> {
  const params = parseParams(orvletWorkflowsCheckParamsSchema, rawParams);
  const { ok, display } = checkSavedWorkflowScript(params.script);
  return { ok, display };
}

/** Writes only a script the workflow analyzer accepts, so a saved file always opens and confirms. */
export async function saveSavedWorkflowScriptOp(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletWorkflowsSaveResult> {
  const params = parseParams(orvletWorkflowsSaveParamsSchema, rawParams);
  const meta = SavedWorkflowMetaSchema.parse(params.meta);
  const check = checkSavedWorkflowScript(params.script);
  if (!check.ok) {
    return { ok: false, reason: "compile_failed", detail: "The script does not compile.", display: check.display };
  }
  return toWireWrite(
    await writeSavedWorkflowWithHistory({
      cwd: params.workspace.workspacePath,
      name: params.name,
      scope: params.scope ?? "project",
      meta,
      script: params.script,
      expectedSha256: params.expectedSha256,
    }),
  );
}

export async function listSavedWorkflowVersionsOp(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletWorkflowsVersionsResult> {
  const params = parseParams(orvletWorkflowsVersionsParamsSchema, rawParams);
  const listed = listSavedWorkflowVersions({
    cwd: params.workspace.workspacePath,
    name: params.name,
    scope: params.scope ?? "project",
  });
  return listed.ok ? { ok: true, versions: listed.versions } : listed;
}

export async function getSavedWorkflowVersionOp(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletWorkflowsGetVersionResult> {
  const params = parseParams(orvletWorkflowsGetVersionParamsSchema, rawParams);
  const version = readSavedWorkflowVersion({
    cwd: params.workspace.workspacePath,
    name: params.name,
    scope: params.scope ?? "project",
    versionId: params.versionId,
  });
  if (version.ok) return { ok: true, meta: version.meta, script: version.script, sha256: version.sha256 };
  if (version.reason === "conflict") return { ok: false, reason: "read_error", detail: version.detail };
  return version.reason === "not_found"
    ? { ok: false, reason: "not_found" }
    : { ok: false, reason: version.reason, detail: version.detail };
}

/** Restores a kept version after the same analyzer check as a save; the replaced file is kept too. */
export async function restoreSavedWorkflowVersionOp(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletWorkflowsRestoreVersionResult> {
  const params = parseParams(orvletWorkflowsRestoreVersionParamsSchema, rawParams);
  const target = {
    cwd: params.workspace.workspacePath,
    name: params.name,
    scope: params.scope ?? "project",
    versionId: params.versionId,
  } as const;
  const version = readSavedWorkflowVersion(target);
  if (version.ok) {
    const check = checkSavedWorkflowScript(version.script);
    if (!check.ok) {
      return {
        ok: false,
        reason: "compile_failed",
        detail: "This version no longer compiles.",
        display: check.display,
      };
    }
  }
  return toWireWrite(
    await restoreSavedWorkflowVersion({ ...target, expectedSha256: params.expectedSha256 }),
  );
}

function toWireWrite(result: SavedWorkflowWriteResult): OrvletWorkflowsSaveResult {
  if (result.ok) return result;
  switch (result.reason) {
    case "not_found":
      return { ok: false, reason: "not_found" };
    case "conflict":
      return { ok: false, reason: "conflict", detail: result.detail, currentSha256: result.currentSha256 };
    default:
      return { ok: false, reason: result.reason, detail: result.detail };
  }
}
