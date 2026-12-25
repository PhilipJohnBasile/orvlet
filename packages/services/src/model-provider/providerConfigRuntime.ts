import { join } from "node:path";
import {
  NodeProviderConfigRuntime,
  PERSONAL_PROVIDER_CONFIG_FILE_NAME,
  type PersonalProviderConfigRecoveryEvent,
  type NodeProviderConfigRuntimeOptions,
} from "@orvlet/provider-node";
import { getAppConfigDir } from "../paths.js";

export interface ProviderConfigRuntimeOptions {
  readonly credentialStore?: NodeProviderConfigRuntimeOptions["credentialStore"];
  readonly orvletBuiltinFilePath: string;
  readonly orvletBuiltinActiveFilePath?: string;
  readonly onPersonalConfigRecovery?: (event: PersonalProviderConfigRecoveryEvent) => void;
  readonly onPersonalConfigPollingError?: (error: unknown) => void;
  readonly personalFilePath?: string;
  readonly personalPollingIntervalMs?: number | false;
  readonly watch?: boolean;
}

/**
 * Services installation layer: supplies the app config directory to the provider runtime.
 * The personal provider file is read and written only by @orvlet/provider-node; the pre-rename
 * `v2/config.json` provider section is not imported (see specs/orvlet-identity.md).
 */
export class ProviderConfigRuntime {
  readonly configService: NodeProviderConfigRuntime["configService"];
  readonly #runtime: NodeProviderConfigRuntime;

  constructor(options: ProviderConfigRuntimeOptions) {
    const runtimeOptions: NodeProviderConfigRuntimeOptions = {
      credentialStore: options.credentialStore,
      orvletBuiltinFilePath: options.orvletBuiltinFilePath,
      orvletBuiltinActiveFilePath: options.orvletBuiltinActiveFilePath,
      onPersonalConfigRecovery: options.onPersonalConfigRecovery,
      onPersonalConfigPollingError: options.onPersonalConfigPollingError,
      personalFilePath:
        options.personalFilePath ?? join(getAppConfigDir(), PERSONAL_PROVIDER_CONFIG_FILE_NAME),
      personalPollingIntervalMs: options.personalPollingIntervalMs,
      watch: options.watch,
    };
    this.#runtime = new NodeProviderConfigRuntime(runtimeOptions);
    this.configService = this.#runtime.configService;
  }

  start(): Promise<void> {
    return this.#runtime.start();
  }

  get personalRepository(): NodeProviderConfigRuntime["personalRepository"] {
    return this.#runtime.personalRepository;
  }

  resolveOrvletBuiltinActiveFilePath(): Promise<string> {
    return this.#runtime.resolveOrvletBuiltinActiveFilePath();
  }

  dispose(): void {
    this.#runtime.dispose();
  }
}

export function createProviderConfigRuntime(
  options: ProviderConfigRuntimeOptions,
): ProviderConfigRuntime {
  return new ProviderConfigRuntime(options);
}
