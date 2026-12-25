import { AI_SESSION_REF_ENTRY_TYPE, foldAiSessionRefs } from "@orvlet/shared/ai-participants";
import { EXTERNAL_AGENT_SESSION_ENTRY_TYPE } from "@orvlet/contracts";
import { resolveExternalAgentForApp } from "./external-agent-binding.js";
import type { OrvletApp } from "./types.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export function createAppExternalAgentOperations(
  ports: AppConstructionAccessors,
): Pick<OrvletApp, "configureExternalAgentOptions" | "switchExternalAgent" | "compactExternalAgent" | "dismissExternalAgentCompaction" | "restartExternalAgent"> {
  const sessionId = ports.sessionId();
  const sessionStore = ports.sessionStore();
  const options = ports.options();
  const workingDirectory = ports.workingDirectory();
  const appVersion = ports.appVersion();
  const logger = ports.logger();
  const traceContext = ports.traceContext();
  return {
    configureExternalAgentOptions: async input => {
      await ports.prepareResume()(traceContext);
      const runtime = ports.runtime();
      if (!runtime) throw new Error("Orvlet runtime is not initialized yet.");
      return runtime.configureExternalAgentOptions(input);
    },
    compactExternalAgent: async () => {
      const runtime = ports.runtime();
      if (!runtime) throw new Error("Orvlet runtime is not initialized yet.");
      await runtime.compactExternalAgent({ traceContext });
    },
    dismissExternalAgentCompaction: async (lastPromptAt) => {
      const runtime = ports.runtime();
      if (!runtime) throw new Error("Orvlet runtime is not initialized yet.");
      await runtime.dismissExternalAgentCompaction({ lastPromptAt, traceContext });
    },
    restartExternalAgent: async () => {
      await ports.prepareResume()(traceContext);
      const runtime = ports.runtime();
      if (!runtime) throw new Error("Orvlet runtime is not initialized yet.");
      await runtime.restartExternalAgent({ traceContext });
    },
    switchExternalAgent: async (request: { agentId: string; useWorktree: boolean } | null) => {
      const runtime = ports.runtime();
      if (!runtime) throw new Error("Orvlet runtime is not initialized yet.");
      // Returning to an agent used earlier in this task: resume its own session where it recorded the last message it saw.
      // Only when switching from a different AI — re-selecting the already-active agent must not attach `resumeSession`
      // (`acpSessionId`), which would defeat `isSameAgentReselection` and restart the live process/session (row 3096).
      const earlier =
        request && runtime.getExternalAgent()?.agentId !== request.agentId
          ? await earlierSessionOf(sessionStore, sessionId, request.agentId)
          : undefined;
      const next = request
        ? await resolveExternalAgentForApp({
            request,
            ...(earlier ? { resumeSession: { nativeId: earlier.nativeId, ...(earlier.cwd ? { cwd: earlier.cwd } : {}) } } : {}),
            ...(options.openCodeTaskTransport ? { openCodeTaskTransport: options.openCodeTaskTransport } : {}),
            resume: false,
            sessionId,
            sessionStore,
            workspacePath: options.runtimeConfig?.workspacePath ?? workingDirectory,
            ...(options.runtimeConfig?.workspaceIdentity
              ? { workspaceIdentity: String(options.runtimeConfig.workspaceIdentity) }
              : {}),
            env: options.env ?? process.env,
            ...(options.workflowWorktreePort ? { worktreePort: options.workflowWorktreePort } : {}),
            clientVersion: appVersion,
            logger,
          })
        : undefined;
      try {
        await runtime.switchExternalAgent(next, {
          traceContext,
          ...(next && earlier ? { resume: { coveredThroughMessageId: earlier.coveredThroughMessageId } } : {}),
        });
      } catch (error) {
        await next?.close();
        throw error;
      }
    },
  };
}

export function resolveAppExternalAgent(ports: AppConstructionAccessors) {
  const options = ports.options();
  const sessionId = ports.sessionId();
  const sessionStore = ports.sessionStore();
  const workingDirectory = ports.workingDirectory();
  const appVersion = ports.appVersion();
  const logger = ports.logger();
  return resolveExternalAgentForApp({
      ...(options.openCodeTaskTransport ? { openCodeTaskTransport: options.openCodeTaskTransport } : {}),
      ...(options.externalAgent ? { request: options.externalAgent } : {}),
      resume: options.resume === true,
      sessionId,
      sessionStore,
      workspacePath: options.runtimeConfig?.workspacePath ?? workingDirectory,
      ...(options.runtimeConfig?.workspaceIdentity ? { workspaceIdentity: String(options.runtimeConfig.workspaceIdentity) } : {}),
      env: options.env ?? process.env,
      ...(options.workflowWorktreePort ? { worktreePort: options.workflowWorktreePort } : {}),
      clientVersion: appVersion,
      logger,
    });
}

/** The agent's own saved session and the last message it saw, or undefined when it cannot be resumed with a delta. */
async function earlierSessionOf(
  store: ReturnType<AppConstructionAccessors["sessionStore"]>,
  sessionId: ReturnType<AppConstructionAccessors["sessionId"]>,
  agentId: string,
): Promise<{ nativeId: string; cwd?: string; coveredThroughMessageId: string } | undefined> {
  if (!store.sessionEntries) return undefined;
  try {
    const [refs, bindings] = await Promise.all([
      store.sessionEntries({ sessionID: sessionId, type: AI_SESSION_REF_ENTRY_TYPE }),
      store.sessionEntries({ sessionID: sessionId, type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE }),
    ]);
    const ref = foldAiSessionRefs(refs, bindings).get(agentId);
    if (!ref || ref.kind !== "acp" || !ref.coveredThroughMessageId) return undefined;
    return { nativeId: ref.nativeId, ...(ref.cwd ? { cwd: ref.cwd } : {}), coveredThroughMessageId: ref.coveredThroughMessageId };
  } catch {
    return undefined;
  }
}
