import {
  createSessionEvent,
  createWorkspaceHookBundleSnapshot,
  type WorkspaceHookBundleSnapshot,
} from "@orvlet/contracts";
import {
  buildWorkspaceHookBundleSnapshot,
  readWorkspaceHookProjectSources,
  readWorkspaceHookScriptStates,
  type WorkspaceHookRuntimeRoot,
} from "@orvlet/shared/workspace-hook-discovery";
import { resolveHookInheritance } from "./workspace-hook-inheritance.js";
import { isAppSafeMode } from "./safe-mode.js";
import { createWorkspaceHookRuntimeSecurity } from "./workspace-hook-trust.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export async function createAppWorkspaceHookSecurity(
  ports: AppConstructionAccessors,
): Promise<ReturnType<typeof createWorkspaceHookRuntimeSecurity>> {
  const appVersion = ports.appVersion();
  const logger = ports.logger();
  const options = ports.options();
  const configResult = ports.configResult();
  const runtimeConfig = ports.runtimeConfig();
  const sessionId = ports.sessionId();
  const workingDirectory = ports.workingDirectory();
  const traceContext = ports.traceContext();
  const runtimeRoot = withRestrictedHooksOff(
    options.restricted === true || isAppSafeMode(options),
    configResult.sources.project.workspaceHookRuntimeRoot ?? {
      // Fallback applies only when config-factory omitted runtimeRoot.
      enabled: runtimeConfig.hooks?.enabled === true,
      timeoutMs: runtimeConfig.hooks?.timeoutMs ?? 60_000,
      maxOutputBytes: runtimeConfig.hooks?.maxOutputBytes ?? 32_768,
    },
  );
  const syncSnapshot = configResult.sources.project.workspaceHookSnapshot;
  const snapshot = syncSnapshot
    ? await hydrateWorkspaceHookSnapshot(syncSnapshot, {
        workingDirectory,
        projectConfigPath: options.projectConfigPath,
        runtimeRoot,
      })
    : undefined;
  const inheritance = snapshot && options.workspaceHookTrustEnabled === true
    ? await resolveHookInheritance(workingDirectory, snapshot.workspaceIdentity)
    : undefined;
  const workspaceHookRuntimeSecurity = createWorkspaceHookRuntimeSecurity({
    inheritance,
    appVersion,
    logger,
    projectConfigPath: options.projectConfigPath,
    policy: options.workspaceHookPolicy,
    policyProvider: options.workspaceHookPolicyProvider,
    reviewHost: options.workspaceHookReviewHost,
    workspaceHookTrustEnabled: options.workspaceHookTrustEnabled,
    runtimeRoot,
    sessionId,
    snapshot,
    userConfigPath: configResult.sources.user.path,
    workingDirectory,
    ...(options.workspaceHookReviewHost
      ? {
          emitReviewEvent: async (event) => {
            const runtime = ports.runtime();
            if (!runtime) throw new Error("Orvlet runtime is not initialized yet.");
            await runtime.appendEvent(
              createSessionEvent(event.type, sessionId, event.payload, {
                traceId: traceContext.traceId,
              }),
              traceContext,
            );
          },
          emitAdmissionEvent: async (event) => {
            const runtime = ports.runtime();
            if (!runtime) throw new Error("Orvlet runtime is not initialized yet.");
            await runtime.appendEvent(
              createSessionEvent(event.type, sessionId, event.payload, {
                traceId: traceContext.traceId,
              }),
              traceContext,
            );
          },
        }
      : {}),
  });
  return workspaceHookRuntimeSecurity;
}

/**
 * Hydrates direct entry script hashes asynchronously so runtime snapshots match Settings and
 * CLI trust digests. Falls back to the fail-closed synchronous snapshot on read errors.
 */
async function hydrateWorkspaceHookSnapshot(
  syncSnapshot: WorkspaceHookBundleSnapshot,
  input: {
    workingDirectory: string;
    projectConfigPath?: string;
    runtimeRoot: WorkspaceHookRuntimeRoot;
  },
): Promise<WorkspaceHookBundleSnapshot> {
  try {
    const discovery = await readWorkspaceHookProjectSources({
      workingDirectory: input.workingDirectory,
      ...(input.projectConfigPath ? { explicitProjectConfigPath: input.projectConfigPath } : {}),
    });
    if (discovery.errors.length > 0 || discovery.sources.length === 0) return syncSnapshot;
    const scriptStates = await readWorkspaceHookScriptStates({
      workspacePath: input.workingDirectory,
      sources: discovery.sources,
    });
    const hydrated = buildWorkspaceHookBundleSnapshot({
      workspaceIdentity: syncSnapshot.workspaceIdentity,
      workspacePath: input.workingDirectory,
      sources: discovery.sources,
      runtimeRoot: input.runtimeRoot,
      scriptStates,
    });
    return hydrated ? createWorkspaceHookBundleSnapshot(hydrated) : syncSnapshot;
  } catch {
    return syncSnapshot;
  }
}

/** Restricted mode (specs/headless-cli.md): no configured hook runs, whatever any layer enabled. */
function withRestrictedHooksOff<T extends { enabled: boolean }>(restricted: boolean, root: T): T {
  return restricted ? { ...root, enabled: false } : root;
}
