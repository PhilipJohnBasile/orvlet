import { randomUUID } from "node:crypto";
import type { ProviderProvisioningResult } from "@orvlet/shared/provider-provisioning";
import type {
  IProviderProvisioningTargetService,
} from "@orvlet/services/model-provider/providerProvisioning";
import type { IServiceAccessor } from "@orvlet/services/accessor";
import { getProviderProvisioningSource } from "@orvlet/services/node";
import type { ProviderProvisioningSource } from "@orvlet/services/model-provider/providerProvisioningSource";
import type { ServiceCollection } from "@orvlet/services/collection";

interface RemoteProviderProvisioningExecutor {
  syncLocalToRemote(): Promise<ProviderProvisioningResult>;
}

const executors = new WeakMap<ServiceCollection, RemoteProviderProvisioningExecutor>();

/** Window Host private execution capability; not exposed to Renderer RPC along with ServiceCollection. */
export function getRemoteProviderProvisioningExecutor(
  services: ServiceCollection,
): RemoteProviderProvisioningExecutor | undefined {
  return executors.get(services);
}

export function registerRemoteProviderProvisioningExecutor(
  services: ServiceCollection,
  executor: RemoteProviderProvisioningExecutor,
): void {
  executors.set(services, executor);
}

function createRemoteProviderProvisioningExecutor(options: {
  source?: ProviderProvisioningSource;
  target?: IProviderProvisioningTargetService;
}): RemoteProviderProvisioningExecutor {
  const syncLocalToRemote = async (): Promise<ProviderProvisioningResult> => {
    const syncId = randomUUID();
    if (!options.source || !options.target) {
      return unsupportedResult(syncId, "Local/Remote Provider Provisioning capability Unavailable");
    }
    try {
      const envelope = await options.source.read(syncId);
      return await options.target.apply(envelope);
    } catch (error) {
      return {
        syncId,
        status: "failed",
        personalProviderCount: 0,
        errorMessage: error instanceof Error ? error.message : String(error),
        rolledBack: true,
      } satisfies ProviderProvisioningResult;
    }
  };

  return { syncLocalToRemote };
}

export function createRemoteProviderProvisioningExecutorFromWorkspace(options: {
  connectionServices: IServiceAccessor;
  sourceServices?: ServiceCollection;
}): RemoteProviderProvisioningExecutor {
  const source = options.sourceServices
    ? getProviderProvisioningSource(options.sourceServices)
    : undefined;
  const target = (
    options.connectionServices as IServiceAccessor & {
      providerProvisioningTargetService?: IProviderProvisioningTargetService;
    }
  ).providerProvisioningTargetService;
  return createRemoteProviderProvisioningExecutor({ source, target });
}

function unsupportedResult(syncId: string, errorMessage: string): ProviderProvisioningResult {
  return {
    syncId,
    status: "unsupported",
    personalProviderCount: 0,
    errorMessage,
    rolledBack: false,
  };
}
