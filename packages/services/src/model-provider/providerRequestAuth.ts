import { HYBRID_MODEL_ID } from "@orvlet/shared/hybrid-routing";
import type { ProviderRegistryService } from "@orvlet/provider";
import {
  isProviderCredentialReference,
  parseProviderCredentialPayload,
  type ProviderCredentialStore,
} from "@orvlet/provider-node";
import {
  MANAGED_REQUIREMENT_BLOCKED_MESSAGE,
  isProviderAllowed,
  type ManagedRequirements,
} from "@orvlet/shared/managed-requirements";
import { ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared/orvlet-engine";
import { orvletBertTaskModelSchema } from "@orvlet/shared/orvlet-engine-bert-tasks";
import { normalizeMemoryLeaseBaseUrl } from "@orvlet/shared/memory-lease-broker";
import type { OrvletEnginePort } from "./orvletEnginePort.js";
import {
  PRIMARY_POOL_KEY_ID,
  poolKeyIds,
  type CredentialPoolState,
} from "./credentialPool.js";
import {
  CredentialSourceError,
  type ProviderCredentialSourceResolver,
} from "./credentialSources/credentialSourceResolver.js";
import {
  isSafeLocalEndpoint,
  type ProviderEndpointCanaryConfig,
  type ProviderEndpointCandidate,
  type ProviderEndpointLease,
  type ProviderEndpointPoolState,
} from "./providerEndpointPool.v153Row1226.js";
import {
  resolveWorkspaceKey,
  type OrvletProviderRuntimeHeadersRequestParams,
  type OrvletProviderRuntimeHeadersResponse,
} from "@orvlet/shared";
import { type WorkspaceProvidersFile } from "@orvlet/shared/workspace-model-providers";
import { workspaceProviderSwitchRefusal } from "./workspaceModelProviderPolicy.js";

import { formatOrvletEngineLoadError, memoryRefusalMessage, readHybridMachineLoad } from "./providerRequestAuthHelpers.js";
export { isOrvletEngineModelNotFoundError, memoryRefusalMessage, missingEngineModelMessage, providerAuthWorkspaceMatches } from "./providerRequestAuthHelpers.js";

/** Secrets remain request-local; neither the registry nor its renderer view is hydrated. */
export function createProviderRequestAuthResolver(options: {
  /** First-party Host profile resolver; null preserves legacy shared provider behavior. */
  resolveAgentProfileAuth?: (request: OrvletProviderRuntimeHeadersRequestParams) => Promise<OrvletProviderRuntimeHeadersResponse | null>;
  start(): Promise<void>;
  registry: Pick<ProviderRegistryService, "getProvider" | "getModel">;
  credentialStore: Pick<ProviderCredentialStore, "load">;
  /** This instance's Orvlet Engine (desktop Host only; specs/orvlet-engine.md, "Provider binding"). */
  orvletEngine?: Pick<OrvletEnginePort, "endpoint" | "memoryLease" | "state" | "load">;
  /** Key selection for providers with a credential pool (specs/credential-pools.md). */
  credentialPools?: CredentialPoolState;
  /** Endpoint selection for local providers with an endpoint pool (specs/ollama-endpoint-pools.md). */
  endpointPools?: ProviderEndpointPoolState;
  /** Helper, AWS and Google ADC credential sources (specs/cloud-provider-credentials.md). */
  credentialSources?: ProviderCredentialSourceResolver;
  /**
   * The account the request's task chose for this provider, from the owning Host's task index
   * (specs/provider-account-switcher.md, "Per-task account"); null follows the active account.
   */
  readTaskProviderAccount?: (scope: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    providerId: string;
  }) => Promise<string | null>;
  /** The administrator's allow-list (specs/managed-policy.md); undefined keeps every provider. */
  readManagedRequirements?: () => Promise<ManagedRequirements | null>;
  /** Per-workspace provider switches (specs/workspace-model-provider-switch.md, row 3182). */
  readWorkspaceProviders?: () => Promise<WorkspaceProvidersFile>;
}): (request: OrvletProviderRuntimeHeadersRequestParams) => Promise<OrvletProviderRuntimeHeadersResponse> {
  return async (request) => {
    const unavailable = (errorMessage: string): OrvletProviderRuntimeHeadersResponse => ({
      headersApplied: false, errorMessage,
    });
    // The administrator's provider allow-list is checked before any credential is resolved: a
    // blocked provider never starts, even when an isolated profile would answer the request.
    if (options.readManagedRequirements) {
      const requirements = await options.readManagedRequirements();
      if (!isProviderAllowed(requirements, request.providerId)) {
        return unavailable(MANAGED_REQUIREMENT_BLOCKED_MESSAGE);
      }
    }
    // A provider the user turned off for this project never starts, even when its global settings
    // are enabled. The same refusal reaches a queued message or a delegated follow-up because every
    // model request carries the workspace; a request already streaming finishes.
    if (options.readWorkspaceProviders) {
      const file = await options.readWorkspaceProviders();
      const refusal = workspaceProviderSwitchRefusal(file, resolveWorkspaceKey(request.workspace), request.providerId);
      if (refusal) return unavailable(refusal);
    }
    // The request schema is strict, so retired account-access fields never reach this point.
    if (request.providerId !== request.modelSelection.providerId) {
      return unavailable("The provider authentication request does not match the selected provider.");
    }
    try {
      if (request.reason === "hybrid-load") {
        await options.start();
        return { headersApplied: true, requestAuth: {}, hybridLoad: await readHybridMachineLoad(options.orvletEngine, options.registry.getProvider(request.providerId)?.templateId) };
      }
      if (request.modelSelection.modelId === HYBRID_MODEL_ID) return unavailable("Hybrid / Auto must resolve an answering backend before inference.");
      const profileAuth = await options.resolveAgentProfileAuth?.(request);
      if (profileAuth) return profileAuth;
      await options.start();
      const provider = options.registry.getProvider(request.providerId);
      const model = options.registry.getModel(request.providerId, request.modelSelection.modelId);
      // A BERT task checkpoint (the privacy filter's neural lane, specs/privacy-filter.md, "Engine
      // endpoint") is not a chat model of the provider; the engine endpoint is the same for it.
      const engineTask =
        provider?.templateId === ORVLET_ENGINE_TEMPLATE_ID &&
        orvletBertTaskModelSchema.safeParse(request.modelSelection.modelId).success;
      if (!provider || (!engineTask && !model?.config.enabled)) {
        return unavailable("The selected provider or model is unavailable. Review your provider settings.");
      }
      if (provider.templateId === ORVLET_ENGINE_TEMPLATE_ID) {
        // The engine's endpoint and token change with every engine process; they are resolved for
        // this request only and never stored.
        if (!options.orvletEngine) {
          return unavailable("The Orvlet Engine runs only in the Orvlet desktop app on this Mac.");
        }
        // Unified-memory lease first (specs/unified-memory-lease-broker.md): a visible chat or agent
        // turn is foreground, a BERT task checkpoint is batch work. Fails open as unprotected.
        const lease = await options.orvletEngine.memoryLease?.({
          engine: { kind: "orvlet-engine" },
          model: request.modelSelection.modelId,
          priority: engineTask ? "batch" : "foreground",
        });
        if (lease?.outcome === "refused") {
          return unavailable(memoryRefusalMessage("Not enough memory for the Orvlet Engine now.", lease.reason, provider, request.modelSelection.modelId));
        }
        try {
          // Native admission precedes endpoint disclosure; task checkpoints have their own path.
          if (!engineTask) await options.orvletEngine.load(request.modelSelection.modelId);
          const endpoint = await options.orvletEngine.endpoint();
          return { headersApplied: true, requestAuth: { apiKey: endpoint.token, baseUrl: endpoint.baseUrl } };
        } catch (error) {
          return unavailable(await formatOrvletEngineLoadError(error, request.modelSelection.modelId, provider, options.orvletEngine));
        }
      }
      // An enrolled external engine on this Mac takes its lease before the request; an endpoint that
      // is not enrolled (or not on loopback) is answered at once and runs as before.
      const localBaseUrl = normalizeMemoryLeaseBaseUrl(provider.config.api?.baseUrl ?? "");
      if (localBaseUrl && options.orvletEngine?.memoryLease) {
        const lease = await options.orvletEngine.memoryLease({
          engine: { kind: "endpoint", baseUrl: localBaseUrl },
          model: request.modelSelection.modelId,
          priority: "interactive",
        });
        if (lease.outcome === "refused") {
          return unavailable(memoryRefusalMessage("Not enough memory for this local model now.", lease.reason, provider, request.modelSelection.modelId));
        }
      }
      const source = provider.config.access.credentialSource;
      if (source) {
        return await resolveSourceCredential(options, request, provider, model, source, unavailable);
      }
      const taskAccountId = await options.readTaskProviderAccount?.({
        taskId: request.sessionId,
        workspacePath: request.workspace.workspacePath,
        ...(request.workspace.workspaceIdentity ? { workspaceIdentity: request.workspace.workspaceIdentity } : {}),
        providerId: request.providerId,
      }) ?? null;
      const accounts = provider.config.access.accounts;
      let ref = provider.config.access.credentialRef;
      // Every reference this provider currently names: the active one and each account's.
      const currentRefs = new Set([ref, ...(accounts?.entries ?? []).map((entry) => entry.credentialRef)]);
      if (taskAccountId !== null) {
        // The task's own account, whatever the active account is; never another account.
        const entry = accounts?.entries.find((candidate) => candidate.id === taskAccountId);
        if (!entry) {
          return unavailable("The account chosen for this task no longer exists. Choose another account for this task.");
        }
        ref = entry.credentialRef;
      }
      if (!ref && taskAccountId === null && (provider.config.access.endpointPool?.providerIds.length ?? 0) > 0) {
        // A keyless local primary with an endpoint pool (specs/ollama-endpoint-pools.md, "Pool
        // routing"): the request only needs an endpoint; nothing is fabricated for the primary.
        const keyless = await resolvePoolEndpoint(options, request, provider, unavailable);
        if (keyless && "headersApplied" in keyless) return keyless;
        if (keyless) {
          return {
            headersApplied: true,
            requestAuth: keyless.member
              ? {
                  ...(keyless.member.apiKey ? { apiKey: keyless.member.apiKey } : {}),
                  ...(keyless.member.headers ? { headers: keyless.member.headers } : {}),
                  endpoint: { endpointId: keyless.lease.endpointId, baseUrl: keyless.lease.baseUrl },
                }
              : {},
            endpointLease: keyless.endpointLease,
          };
        }
      }
      if (!ref && taskAccountId === null && !(accounts?.entries.length) && localBaseUrl) {
        // A keyless provider on this Mac (llama.cpp, Ollama, LM Studio, …) asks only for its memory
        // lease above (specs/unified-memory-lease-broker.md, "Host path"); it needs no credential.
        return { headersApplied: true, requestAuth: {} };
      }
      if (!ref || !isProviderCredentialReference(ref)) {
        return unavailable("This provider has no saved credential on this host. Configure its credentials in Settings.");
      }
      const binding = request.credentialBinding;
      // A task with its own account is not bound to the active account: a switch elsewhere neither
      // changes nor fails it, but the bound reference must still be one of this provider's.
      const boundRefMatches = taskAccountId === null
        ? binding?.credentialRef === ref
        : binding?.credentialRef !== undefined && currentRefs.has(binding.credentialRef);
      if (!binding || !boundRefMatches ||
        binding.apiType !== provider.config.api.type || binding.baseUrl !== provider.config.api.baseUrl) {
        return unavailable("Provider settings changed after this model request was prepared. Retry with the current provider settings.");
      }
      const raw = await options.credentialStore.load(ref);
      if (raw === null) {
        return unavailable("The saved provider credential is missing on this host. Configure it in Settings.");
      }
      const payload = parseProviderCredentialPayload(raw, request.providerId);
      // A provider edit or removal while the keychain was locked invalidates this result.
      if (options.registry.getProvider(request.providerId) !== provider ||
        options.registry.getModel(request.providerId, request.modelSelection.modelId) !== model) {
        return unavailable("Provider settings changed during credential access. Retry the model request.");
      }
      const pool = selectPoolKey(options.credentialPools, request, provider.config.access.keyPool, payload);
      const apiKey = pool?.apiKey ?? payload.apiKey;
      const endpoint = await resolvePoolEndpoint(options, request, provider, unavailable);
      if (endpoint && "headersApplied" in endpoint) return endpoint;
      if (endpoint?.member) {
        // A pool member's own endpoint and credential; the primary's key never leaves with it.
        return {
          headersApplied: true,
          requestAuth: {
            ...(endpoint.member.apiKey ? { apiKey: endpoint.member.apiKey } : {}),
            ...(endpoint.member.headers ? { headers: endpoint.member.headers } : {}),
            endpoint: { endpointId: endpoint.lease.endpointId, baseUrl: endpoint.lease.baseUrl },
          },
          endpointLease: endpoint.endpointLease,
        };
      }
      return {
        headersApplied: true,
        requestAuth: {
          ...(apiKey ? { apiKey } : {}),
          ...(payload.headers ? { headers: payload.headers } : {}),
          // The account whose key signs this request (row 3073): per-response records name it,
          // not the provider's active account (specs/rate-limits-and-reset.md).
          ...(ref ? { credentialRef: ref } : {}),
        },
        ...(pool ? { credentialPool: pool.credentialPool } : {}),
        ...(endpoint ? { endpointLease: endpoint.endpointLease } : {}),
      };
    } catch {
      return unavailable("Secure provider credentials are unavailable. Unlock your system credential store or save the provider credentials again.");
    }
  };
}

type RegistryProvider = NonNullable<ReturnType<ProviderRegistryService["getProvider"]>>;
type RegistryModel = ReturnType<ProviderRegistryService["getModel"]>;
type CredentialSource = NonNullable<RegistryProvider["config"]["access"]["credentialSource"]>;

/**
 * A provider with a credential source (specs/cloud-provider-credentials.md): the Host resolves the
 * source for this request only. Saved custom headers (and stored AWS keys) still come from the
 * credential store; a source's own failure is reported with its own message.
 */
async function resolveSourceCredential(
  options: Parameters<typeof createProviderRequestAuthResolver>[0],
  request: OrvletProviderRuntimeHeadersRequestParams,
  provider: RegistryProvider,
  model: RegistryModel,
  source: CredentialSource,
  unavailable: (message: string) => OrvletProviderRuntimeHeadersResponse,
): Promise<OrvletProviderRuntimeHeadersResponse> {
  if (!options.credentialSources) {
    return unavailable("This host cannot resolve the provider's credential source.");
  }
  const ref = provider.config.access.credentialRef ?? undefined;
  const binding = request.credentialBinding;
  if (
    !binding ||
    binding.credentialSource !== source.type ||
    (binding.credentialRef ?? undefined) !== ref ||
    binding.apiType !== provider.config.api.type ||
    binding.baseUrl !== provider.config.api.baseUrl
  ) {
    return unavailable("Provider settings changed after this model request was prepared. Retry with the current provider settings.");
  }
  let payload: ReturnType<typeof parseProviderCredentialPayload> | undefined;
  const loadPayload = async () => {
    if (payload || !ref || !isProviderCredentialReference(ref)) return payload;
    const raw = await options.credentialStore.load(ref);
    if (raw === null) {
      throw new CredentialSourceError("The saved provider credential is missing on this host. Configure it in Settings.");
    }
    payload = parseProviderCredentialPayload(raw, request.providerId);
    return payload;
  };
  let credential;
  try {
    await loadPayload();
    credential = await options.credentialSources.resolve({
      providerId: request.providerId,
      source,
      loadStoredApiKey: async () => (await loadPayload())?.apiKey,
      ...(request.credentialRefresh ? { refresh: true } : {}),
    });
  } catch (error) {
    if (error instanceof CredentialSourceError) return unavailable(error.message);
    throw error;
  }
  // A provider edit or removal while the source ran invalidates this result.
  if (options.registry.getProvider(request.providerId) !== provider ||
    options.registry.getModel(request.providerId, request.modelSelection.modelId) !== model) {
    return unavailable("Provider settings changed during credential access. Retry the model request.");
  }
  const headers = { ...payload?.headers, ...credential.headers };
  return {
    headersApplied: true,
    requestAuth: {
      ...(credential.apiKey ? { apiKey: credential.apiKey } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(credential.aws ? { aws: { ...credential.aws } } : {}),
    },
    credentialRefreshable: true,
  };
}

/**
 * Applies the previous attempt's outcome and chooses this attempt's pool key. Only keys of the
 * requested provider's own pool are candidates, so a pool can never change the provider or model.
 */
function selectPoolKey(
  pools: CredentialPoolState | undefined,
  request: OrvletProviderRuntimeHeadersRequestParams,
  keyPool: { readonly strategy: "round-robin" | "fill-first"; readonly keys: ReadonlyArray<{ readonly id?: string }> } | null | undefined,
  payload: { readonly apiKey?: string; readonly poolKeys?: ReadonlyArray<{ readonly id: string; readonly apiKey: string }> },
): { apiKey: string; credentialPool: { keyId: string; available: boolean; poolSize: number } } | undefined {
  // Empty keys are never pooled: rotation could not tell them apart from an absent key.
  if (!pools || !keyPool || !payload.apiKey?.trim()) return undefined;
  const values = new Map<string, string>([[PRIMARY_POOL_KEY_ID, payload.apiKey]]);
  for (const key of payload.poolKeys ?? []) if (key.apiKey.trim()) values.set(key.id, key.apiKey);
  // Only keys that are both listed and stored take part; a missing value is skipped, never invented.
  const keyIds = (poolKeyIds(keyPool) ?? []).filter((id) => values.has(id));
  if (keyIds.length < 2) return undefined;
  if (request.credentialOutcome) {
    pools.report(request.providerId, keyIds, request.credentialOutcome);
  }
  const selection = pools.select(request.providerId, keyIds, keyPool.strategy, {
    recordUnavailable: request.credentialOutcome === undefined,
  });
  return {
    apiKey: values.get(selection.keyId)!,
    credentialPool: { keyId: selection.keyId, available: selection.available, poolSize: keyIds.length },
  };
}

type PoolEndpointResolution =
  | OrvletProviderRuntimeHeadersResponse
  | {
      lease: ProviderEndpointLease;
      endpointLease: NonNullable<
        Extract<OrvletProviderRuntimeHeadersResponse, { headersApplied: true }>["endpointLease"]
      >;
      /** Set when a member (not the primary provider) was selected: its own credential material. */
      member?: { apiKey?: string; headers?: Record<string, string> };
    }
  | undefined;

/** One agent process per workspace runtime holds leases; they are dropped when it goes away. */
export function providerEndpointLeaseOwnerKey(workspace: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}): string {
  return `${resolveWorkspaceKey(workspace)}\u0000${workspace.remoteSessionId ?? ""}`;
}

/** The pool's explicitly selected canary (specs/ollama-endpoint-pools.md, "Circuit and canary"). */
function poolCanary(provider: RegistryProvider, poolId: string): { canary?: ProviderEndpointCanaryConfig } {
  const canary = provider.config.access.endpointPool?.canary;
  return canary && canary.providerId !== poolId
    ? { canary: { endpointId: canary.providerId, percent: canary.percent } }
    : {};
}

/**
 * Local endpoint pool (specs/ollama-endpoint-pools.md, "Pool routing"): the primary provider and
 * each member that is saved, uses the same API format, a safe local URL and serves the exact
 * selected model id. A request binds one endpoint for its whole life; a later attempt that names
 * its lease gets the same endpoint or nothing, never a replacement.
 */
async function resolvePoolEndpoint(
  options: Parameters<typeof createProviderRequestAuthResolver>[0],
  request: OrvletProviderRuntimeHeadersRequestParams,
  provider: RegistryProvider,
  unavailable: (message: string) => OrvletProviderRuntimeHeadersResponse,
): Promise<PoolEndpointResolution> {
  const memberIds = [...new Set(provider.config.access.endpointPool?.providerIds ?? [])]
    .filter((id) => id !== request.providerId);
  if (!options.endpointPools || memberIds.length === 0) {
    // A request bound to a pool endpoint is never quietly moved to the primary when the pool goes away.
    return request.endpointLease
      ? unavailable("The local endpoint pool this request was bound to no longer exists. Send the request again.")
      : undefined;
  }
  const modelId = request.modelSelection.modelId;
  const apiType = provider.config.api.type;
  const candidates: ProviderEndpointCandidate[] = [
    { endpointId: request.providerId, baseUrl: provider.config.api.baseUrl, modelIds: [modelId], configuredOrder: 0 },
  ];
  const members = new Map<string, RegistryProvider>();
  memberIds.forEach((id, index) => {
    const member = options.registry.getProvider(id);
    const memberModel = member ? options.registry.getModel(id, modelId) : undefined;
    const serves =
      member !== undefined &&
      member.config.api.type === apiType &&
      memberModel?.config.enabled === true &&
      isSafeLocalEndpoint(member.config.api.baseUrl);
    if (member) members.set(id, member);
    candidates.push({
      endpointId: id,
      baseUrl: member?.config.api.baseUrl ?? "",
      modelIds: serves ? [modelId] : [],
      configuredOrder: index + 1,
    });
  });
  const ownerKey = providerEndpointLeaseOwnerKey(request.workspace);
  const poolId = request.providerId;
  const lease = request.endpointLease
    ? options.endpointPools.lookup({ poolId, leaseId: request.endpointLease.leaseId, modelId, candidates, ownerKey })
    : options.endpointPools.select({ poolId, requestId: request.requestId, modelId, candidates, ownerKey, ...poolCanary(provider, poolId) });
  if (!lease) {
    return unavailable(
      request.endpointLease
        ? "The local endpoint this request was bound to is no longer available. Send the request again to use another endpoint."
        : "No healthy endpoint in this provider's local endpoint pool serves the selected model right now.",
    );
  }
  const poolSize = candidates.filter((candidate) => candidate.modelIds.length > 0 && isSafeLocalEndpoint(candidate.baseUrl)).length;
  const endpointLease = { leaseId: lease.leaseId, endpointId: lease.endpointId, poolSize: Math.max(1, poolSize) };
  if (lease.endpointId === request.providerId) return { lease, endpointLease };
  const member = members.get(lease.endpointId);
  if (!member) return unavailable("The selected local endpoint is no longer configured.");
  const ref = member.config.access.credentialRef;
  if (!ref) {
    // A keyless local instance (for example Ollama): nothing is fabricated.
    return { lease, endpointLease, member: {} };
  }
  if (!isProviderCredentialReference(ref)) {
    return unavailable("The selected local endpoint has no valid saved credential on this host. Configure it in Settings.");
  }
  const raw = await options.credentialStore.load(ref);
  if (raw === null) {
    return unavailable("The selected local endpoint's saved credential is missing on this host. Configure it in Settings.");
  }
  const payload = parseProviderCredentialPayload(raw, lease.endpointId);
  if (options.registry.getProvider(lease.endpointId) !== member) {
    return unavailable("Provider settings changed during credential access. Retry the model request.");
  }
  return {
    lease,
    endpointLease,
    member: {
      ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
      ...(payload.headers ? { headers: payload.headers } : {}),
    },
  };
}
