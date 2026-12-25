// Opens an agent app for a headless command that does not submit a prompt (`orvlet review`,
// specs/headless-cli.md): the project's `.env`, the provider registry, an optional `--model`, and a
// broker that denies every prompt. The caller closes it with `close()`.
import { createDenyPermissionBroker } from "@orvlet/core";
import type { GlobalOptions } from "@orvlet/shared-types";
import type { DoctorRepairFacts } from "@orvlet/shared/doctor-repairs";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import type { RunDependencies } from "./cli-types.js";
import { loadCliDotenv } from "./env.js";
import { readCliConfigOverrides } from "./config-overrides.js";
import { DEFAULT_CLI_CLEANUP_TIMEOUT_MS, runCliCleanupWithTimeout } from "./shutdown.js";

type BootstrapModule = Awaited<ReturnType<typeof loadBootstrapModule>>;
export type HeadlessApp = Awaited<ReturnType<BootstrapModule["createOrvletApp"]>>;

export interface OpenedHeadlessApp {
  app: HeadlessApp;
  /** The provider's configured base URL (`specs/qualitative-research-coding.md` weights identity). */
  getProviderBaseUrl(providerId: string): string | undefined;
  /**
   * Doctor repair facts (specs/doctor-repairs.md, CLI): the stored default and the providers and
   * models this registry resolved. The resolved registry holds only usable entries, so the CLI
   * reports a turned-off default as missing (choose or clear it), never as off.
   */
  readDoctorRepairFacts(): DoctorRepairFacts;
  close(): Promise<void>;
}

export async function openHeadlessApp(input: {
  deps: RunDependencies;
  options: GlobalOptions;
  version: string;
  workingDirectory: string;
  /** `--model <provider>/<model>`. */
  model?: string;
}): Promise<OpenedHeadlessApp> {
  const { deps, options } = input;
  const env = deps.env ?? process.env;
  const dotenv = (deps.loadDotenv ?? loadCliDotenv)({ cwd: input.workingDirectory, env });
  if (dotenv.error) {
    throw new Error(`Failed to load environment file: ${dotenv.path}`, { cause: dotenv.error });
  }
  const bootstrap = deps.createOrvletApp ? undefined : await loadBootstrapModule();
  const createApp = deps.createOrvletApp ?? bootstrap?.createOrvletApp;
  const startRegistry =
    deps.startProcessProviderRegistryRuntime ?? bootstrap?.startProcessProviderRegistryRuntime;
  if (!createApp || !startRegistry) throw new Error("Orvlet app factory is unavailable.");
  const registry = await startRegistry(
    env,
    deps.skipUserConfig
      ? {}
      : {
          standalone: deps.userConfigPath
            ? { legacyCliUserConfigFilePath: deps.userConfigPath }
            : {},
        },
  );
  try {
    let modelSelection;
    if (input.model) {
      if (!bootstrap) throw new Error("--model needs the bootstrap module.");
      modelSelection = bootstrap.completeModelFlag(
        bootstrap.parseAcpModelFlag(input.model),
        registry.runtime.registryService,
      );
    }
    const app = await createApp({
      configOverrides: readCliConfigOverrides(options.configOverrides),
      env,
      permissionBroker: createDenyPermissionBroker(),
      providerRegistry: registry.runtime.registryService,
      configuredDefaultModelSelection: registry.configuredDefaultModelSelection,
      ...(registry.providerRuntimeHeadersPort
        ? { providerRuntimeHeadersPort: registry.providerRuntimeHeadersPort }
        : {}),
      resume: false,
      runtimeConfig: {
        // Read-only session; the reviewer runs its own read-only executor anyway.
        mode: "plan",
        ...(modelSelection ? { modelSelection } : {}),
        memory: { extractionEnabled: false },
        modelStreaming: "on",
        presentationSurface: "terminal",
        // specs/composer-resume-session.md: this process was started by the terminal CLI.
        sessionOrigin: "cli",
        workingDirectory: input.workingDirectory,
      },
      uiDetectedLocale: options.detectedLocale,
      uiLocale: options.locale,
      version: input.version,
    });
    const timeoutMs = Math.max(
      1,
      Math.trunc(deps.shutdownCleanupTimeoutMs ?? DEFAULT_CLI_CLEANUP_TIMEOUT_MS),
    );
    return {
      app,
      getProviderBaseUrl: (providerId: string) =>
        registry.runtime.registryService.getProvider(providerId)?.config?.api?.baseUrl,
      readDoctorRepairFacts: () => {
        const selection = registry.configuredDefaultModelSelection;
        return {
          ...(selection
            ? {
                defaultSelection: {
                  providerId: selection.providerId,
                  modelId: selection.modelId,
                  ...(selection.options?.reasoningLevel
                    ? { options: { reasoningLevel: selection.options.reasoningLevel } }
                    : {}),
                },
              }
            : {}),
          providers: registry.runtime.registryService.getView().providers.map((provider) => ({
            providerId: provider.providerId,
            name: provider.providerName?.trim() || provider.providerId,
            enabled: true,
            models: provider.models.map((model) => ({ modelId: model.modelId, enabled: true })),
          })),
        };
      },
      close: async () => {
        await runCliCleanupWithTimeout(async () => app.close?.(), timeoutMs);
        registry.dispose();
      },
    };
  } catch (error) {
    registry.dispose();
    throw error;
  }
}
