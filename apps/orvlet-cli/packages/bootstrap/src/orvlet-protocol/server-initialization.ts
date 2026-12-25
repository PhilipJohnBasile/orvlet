import { createProtocolStorageKeyProvider } from "./storage-key-port.js";
import {
  setAuditHeadListener,
  setAuditSigningKeyProvider,
  setStorageKeyProvider,
} from "@orvlet/adapters/storage";
import {
  createProtocolAuditHeadRecorder,
  createProtocolAuditSigningKeyProvider,
  createProtocolBrokerSecretProvider,
  createProtocolPastedSecretResolver,
  createProtocolSecretRequestStore,
} from "./audit-log.js";
import { setPastedSecretResolver, setSecretRequestStore } from "@orvlet/shared/pasted-secrets";
import { setCredentialBrokerSecretProvider } from "@orvlet/adapters/sandbox";
import { setMcpOAuthHostRequester } from "@orvlet/adapters/mcp";
import { createProtocolMcpOAuthRequester } from "./mcp-oauth-host-requester.js";
import { InMemoryWorkspaceHookPolicyProvider } from "@orvlet/core";
import { FolderTrustWorkspaceHookPolicyProvider, resolveFolderTrustFilePath } from "../app/folder-trust-hook-policy.js";
import { ProtocolRuntimeResources } from "./runtime-resources.js";
import { V4InteractionRegistry, resolveV4InteractionRegistryOptionsFromEnv } from "../orvlet-protocol-v4/interaction-registry.js";
import { createConversationV4Gateway } from "./v4-bridge.js";
import { createSessionResidentPoolHost } from "./session-residency.js";
import { DEFAULT_SESSION_RESIDENT_HIGH_WATER_COUNT, SessionResidentPool } from "./session-resident-pool.js";
import { createProtocolBrowserControlBroker } from "./browser-control-broker.js";
import {
  createProtocolLogger,
  type OrvletProtocolAgentDependencies,
  type OrvletProtocolAgentServerContext,
  type OrvletProtocolSessionRecord,
} from "./server-types.js";
import { createInMemorySessionEventStore } from "@orvlet/contracts";

export function createProtocolServerContext(
  deps: OrvletProtocolAgentDependencies,
  runtimeResources: ProtocolRuntimeResources,
  callbacks: Pick<OrvletProtocolAgentServerContext, "notify" | "requestClient">,
) {
    const resolvedDeps = {
      ...deps,
      createOrvletApp: runtimeResources.create,
      // Default turn window retention strategy.
      createSessionEventStore:
        deps.createSessionEventStore ?? (() => createInMemorySessionEventStore()),
      // Folder trust is a prerequisite for workspace hooks (specs/tool-approvals.md); an injected
      // provider (tests, managed policy) is used as given.
      workspaceHookPolicyProvider:
        deps.workspaceHookPolicyProvider ??
        new FolderTrustWorkspaceHookPolicyProvider(new InMemoryWorkspaceHookPolicyProvider(), {
          filePath: resolveFolderTrustFilePath(deps.env ?? process.env),
        }),
    };
    const logger = createProtocolLogger(resolvedDeps);
    const context: OrvletProtocolAgentServerContext = {
      assertServing: () => runtimeResources.assertServing(),
      deps: resolvedDeps,
      logger: logger,
      appRuntimePreferences: {
        askUserQuestionAutoResolutionEnabled: true,
        modelIoFullRetentionEnabled: false,
        // Dynamic workflow gate fail-closed: the host must clear workspace/updateDynamicWorkflowPolicy
        // Only opened.
        dynamicWorkflowEnabled: false,
      },
      notify: callbacks.notify,
      requestClient: callbacks.requestClient,
      sessions: new Map<string, OrvletProtocolSessionRecord>(),
      // Interaction reply registry (the combination point of broker reverse request × v4 resolveInteraction command).
      v4Interactions: new V4InteractionRegistry(
        resolveV4InteractionRegistryOptionsFromEnv(deps.env ?? process.env),
      ),
    };

  return { context, logger };
}

export function attachProtocolServerServices(
  context: OrvletProtocolAgentServerContext,
  deps: OrvletProtocolAgentDependencies,
) {
    // Encrypted local storage: sealed rows are opened with the key this Host hands over on request
    // (specs/encrypted-storage.md).
    setStorageKeyProvider(createProtocolStorageKeyProvider(context));
    // Audit log (specs/audit-log.md): entries are signed with the key this Host holds.
    setAuditSigningKeyProvider(createProtocolAuditSigningKeyProvider(context));
    // Each signed append's head goes to the Host, which keeps it as the log's anchor.
    setAuditHeadListener(createProtocolAuditHeadRecorder(context));
    // Credential broker (specs/credential-broker.md): secrets stay in this Host's credential store.
    setCredentialBrokerSecretProvider(createProtocolBrokerSecretProvider(context));
    // Pasted secrets (specs/pasted-secret-vault.md): values stay in this Host's credential store.
    setPastedSecretResolver(createProtocolPastedSecretResolver(context));
    // Agent-requested secrets (row 3127, specs/agent-secret-requests.md): the Host stores the user's answer.
    setSecretRequestStore(createProtocolSecretRequestStore(context));
    // MCP OAuth sign-ins are kept by the owning Host's OS-backed store (specs/mcp-oauth-storage.md).
    setMcpOAuthHostRequester(createProtocolMcpOAuthRequester(context));
    // v4 channel: the gateway close-package context blurs output and command side effects, and immediately builds up a pending reply.
    context.v4Gateway = createConversationV4Gateway(context);
    const browserControlPort = createProtocolBrowserControlBroker(context);
    const sessionResidentTargetCount =
      deps.sessionResidentPoolOptions?.targetCount ?? deps.sessionResidentTargetCount;
    const sessionResidentHighWaterCount =
      deps.sessionResidentPoolOptions?.highWaterCount ??
      (sessionResidentTargetCount === undefined
        ? undefined
        : Math.max(DEFAULT_SESSION_RESIDENT_HIGH_WATER_COUNT, sessionResidentTargetCount));
    // The single CLI resident session type: built proactively by protocol request release, with the resource sampler only at the bottom.
    context.sessionResidentPool = new SessionResidentPool(
      createSessionResidentPoolHost(context),
      {
        ...deps.sessionResidentPoolOptions,
        // The legacy target covers high/low at the same time, which causes the window to collapse to 0; only cover low.
        // Only when the configured target's high exceeds the default high is the high hidden; the invalid combination is still rejected by the pool.
        highWaterCount: sessionResidentHighWaterCount,
        targetCount: sessionResidentTargetCount,
      },
    );
  return browserControlPort;
}
