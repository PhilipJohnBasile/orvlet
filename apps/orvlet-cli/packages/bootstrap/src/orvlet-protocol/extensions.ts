// Settings → Extensions (specs/extensions.md): list the extensions discovered for a workspace and
// change one extension's settings, on the machine that runs the workspace.
import {
  orvletExtensionsTestParamsSchema,
  orvletExtensionsListParamsSchema,
  orvletExtensionsUpdateParamsSchema,
  orvletExtensionsWidgetsParamsSchema,
  type OrvletExtensionsListResult,
  type OrvletExtensionsTestResult,
  type OrvletExtensionsUpdateResult,
  type OrvletExtensionsWidgetsResult,
} from "@orvlet/shared";
import {
  findWorkspaceExtension,
  listWorkspaceExtensions,
  loadSessionExtensions,
  resolveExtensionPaths,
  updateExtensionSettings,
} from "../extensions/index.js";
import { runExtensionTests } from "../extensions/test-harness.js";
import { resolveOrvletPlugins } from "../plugins.js";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

function workspacePlugins(context: OrvletProtocolAgentServerContext, workspacePath: string) {
  try {
    return resolveOrvletPlugins({
      env: context.deps.env,
      logger: context.logger,
      workingDirectory: workspacePath,
    }).plugins.map((plugin) => ({ id: plugin.id, rootPath: plugin.rootPath, enabled: plugin.enabled }));
  } catch {
    return [];
  }
}

export async function listExtensionsOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletExtensionsListResult> {
  const params = parseParams(orvletExtensionsListParamsSchema, rawParams);
  const workspacePath = params.workspace.workspacePath;
  const workspaceIdentity = params.workspace.workspaceIdentity?.trim() || undefined;
  return await listWorkspaceExtensions({
    env: context.deps.env,
    logger: context.logger,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    plugins: workspacePlugins(context, workspacePath),
  });
}

/**
 * Renders the status-bar widgets of the extensions that load for this workspace (specs/extensions.md,
 * "Widgets"). The extensions are loaded with the same selection rules as a task and disposed after.
 */
export async function listExtensionWidgetsOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletExtensionsWidgetsResult> {
  const params = parseParams(orvletExtensionsWidgetsParamsSchema, rawParams);
  const workspacePath = params.workspace.workspacePath;
  const workspaceIdentity = params.workspace.workspaceIdentity?.trim() || undefined;
  const session = await loadSessionExtensions({
    env: context.deps.env,
    logger: context.logger,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    plugins: workspacePlugins(context, workspacePath),
    sessionId: "extension-widgets",
  });
  try {
    return { widgets: (await session.renderWidgets()).slice(0, 200) };
  } finally {
    session.dispose();
  }
}

/**
 * Runs one extension's offline tests (specs/extension-test-harness.md). A project extension runs
 * only while it loads (trusted folder, enabled for its current source); an extension the allowlist
 * blocks never runs.
 */
export async function testExtensionOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletExtensionsTestResult> {
  const params = parseParams(orvletExtensionsTestParamsSchema, rawParams);
  const workspacePath = params.workspace.workspacePath;
  const workspaceIdentity = params.workspace.workspaceIdentity?.trim() || undefined;
  const found = await findWorkspaceExtension(
    {
      env: context.deps.env,
      logger: context.logger,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      plugins: workspacePlugins(context, workspacePath),
    },
    params.id,
  );
  if (!found) return { ok: false, message: "This extension is no longer there. Reload the list." };
  if (found.status === "blocked") return { ok: false, message: "The extension allowlist blocks this extension, so its tests do not run." };
  if (found.source === "project" && found.status !== "loaded") {
    return { ok: false, message: "Project extensions run their tests only while they load: trust the folder and turn the extension on first." };
  }
  const report = await runExtensionTests({ path: found.path });
  return {
    ok: true,
    report: {
      ...report,
      files: report.files.slice(0, 100),
      cases: report.cases.slice(0, 5_000).map((entry) => ({
        ...entry,
        name: entry.name.slice(0, 200),
        ...(entry.message ? { message: entry.message.slice(0, 2_000) } : {}),
      })),
      ...(report.loadError ? { loadError: report.loadError.slice(0, 2_000) } : {}),
      logs: report.logs.slice(-200).map((line) => line.slice(0, 2_000)),
    },
  };
}

export async function updateExtensionOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletExtensionsUpdateResult> {
  const params = parseParams(orvletExtensionsUpdateParamsSchema, rawParams);
  const workspacePath = params.workspace.workspacePath;
  const workspaceIdentity = params.workspace.workspaceIdentity?.trim() || undefined;
  const found = await findWorkspaceExtension(
    {
      env: context.deps.env,
      logger: context.logger,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      plugins: workspacePlugins(context, workspacePath),
    },
    params.id,
  );
  if (!found) return { ok: false, message: "This extension is no longer there. Reload the list." };
  // Model providers (specs/extensions-model-providers.md, "Consent"): Allow pins the source the
  // extension has now; turning it off removes the grant.
  const grant = params.modelProviderGrant;
  if (grant?.allowed) {
    if (!found.loaded) {
      return {
        ok: false,
        message: "Turn the extension on first; its model providers can be allowed only while it loads.",
      };
    }
    if (!found.hash) {
      return { ok: false, message: "The extension's files cannot be read, so its model provider cannot be allowed." };
    }
    if (!found.modelProviderIds.includes(grant.id)) {
      return { ok: false, message: "The extension no longer registers this model provider. Reload the list." };
    }
  }
  if (found.source === "project" && params.enabled === true && !found.folderTrusted) {
    return { ok: false, message: "Trust this folder first; project extensions only load in trusted folders." };
  }
  if (found.source === "project" && params.enabled === true && !found.hash) {
    return { ok: false, message: "The extension's files cannot be read, so it cannot be enabled." };
  }
  const paths = resolveExtensionPaths(context.deps.env);
  return await updateExtensionSettings(paths.settingsFile, params.id, {
    ...(params.enabled === undefined ? {} : { enabled: params.enabled }),
    ...(params.allowToolInterception === undefined
      ? {}
      : { allowToolInterception: params.allowToolInterception }),
    // Enabling a project extension approves exactly the source it has now.
    ...(found.source === "project" && params.enabled !== undefined
      ? { approvedHash: params.enabled ? (found.hash ?? null) : null }
      : {}),
    ...(grant
      ? { modelProviderGrant: { id: grant.id, approvedHash: grant.allowed ? (found.hash ?? null) : null } }
      : {}),
  });
}
