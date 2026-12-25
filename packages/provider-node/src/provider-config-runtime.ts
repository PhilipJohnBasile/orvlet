import {
  ProviderConfigService,
  type ProviderConfigLayerSnapshot,
  type ProviderConfigLayerUpdate,
} from "@orvlet/provider";
import { NodeOrvletBuiltinProviderConfigSource } from "./orvlet-builtin-provider-config-source.js";
import {
  NodePersonalProviderConfigRepository,
  type PersonalProviderConfigRecoveryEvent,
} from "./personal-provider-config-repository.js";
import type { ProviderCredentialStore } from "./provider-credentials.js";

export interface NodeProviderConfigRuntimeOptions {
  readonly orvletBuiltinFilePath: string;
  readonly orvletBuiltinActiveFilePath?: string;
  readonly onPersonalConfigRecovery?: (event: PersonalProviderConfigRecoveryEvent) => void;
  readonly onPersonalConfigPollingError?: (error: unknown) => void;
  readonly personalFilePath: string;
  readonly credentialStore?: ProviderCredentialStore;
  readonly personalPollingIntervalMs?: number | false;
  readonly importLegacy?: (
    orvletBuiltin: ProviderConfigLayerSnapshot,
  ) => Promise<ProviderConfigLayerUpdate | null>;
  readonly watch?: boolean;
}

/** Sets up a runtime boundary for Orvlet built-in/personal config shared within one Node.js process. */
export class NodeProviderConfigRuntime {
  readonly configService: ProviderConfigService;
  readonly #orvletBuiltinSource: NodeOrvletBuiltinProviderConfigSource;
  readonly #personalRepository: NodePersonalProviderConfigRepository;
  #startPromise: Promise<void> | null = null;
  #disposed = false;

  constructor(options: NodeProviderConfigRuntimeOptions) {
    this.#orvletBuiltinSource = new NodeOrvletBuiltinProviderConfigSource({
      bundledFilePath: options.orvletBuiltinFilePath,
      activeFilePath: options.orvletBuiltinActiveFilePath,
      watch: options.watch,
    });
    this.#personalRepository = new NodePersonalProviderConfigRepository({
      filePath: options.personalFilePath,
      credentialStore: options.credentialStore,
      onRecovery: options.onPersonalConfigRecovery,
      onPollingError: options.onPersonalConfigPollingError,
      pollingIntervalMs: options.personalPollingIntervalMs,
      ...(options.importLegacy
        ? {
            importLegacy: async () => options.importLegacy!(await this.#orvletBuiltinSource.read()),
          }
        : {}),
    });
    this.configService = new ProviderConfigService({
      orvletBuiltinSource: this.#orvletBuiltinSource,
      personalRepository: this.#personalRepository,
    });
  }

  resolveOrvletBuiltinActiveFilePath(): Promise<string> {
    return Promise.resolve(this.#orvletBuiltinSource.activeFilePath);
  }

  get personalRepository(): import("@orvlet/provider").PersonalProviderConfigRepository {
    return this.#personalRepository;
  }

  start(): Promise<void> {
    if (this.#disposed) throw new Error("NodeProviderConfigRuntime already dispose");
    if (this.#startPromise) return this.#startPromise;
    // The built-in catalog is bundled and read locally; there is no refresh request or timer.
    const startPromise = this.configService.read().then(() => undefined);
    this.#startPromise = startPromise;
    void startPromise.catch(() => {
      if (this.#startPromise === startPromise) this.#startPromise = null;
    });
    return startPromise;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.configService.dispose();
    this.#personalRepository.dispose();
    this.#orvletBuiltinSource.dispose();
  }
}

export function createNodeProviderConfigRuntime(
  options: NodeProviderConfigRuntimeOptions,
): NodeProviderConfigRuntime {
  return new NodeProviderConfigRuntime(options);
}
