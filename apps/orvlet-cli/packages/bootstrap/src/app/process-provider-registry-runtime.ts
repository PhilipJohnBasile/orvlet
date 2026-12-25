import {
NodeModelSelectionConfigRepository,
NodeProviderRegistryRuntime,
resolveNodeProviderRuntimePaths,
ORVLET_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV,
} from "@orvlet/provider-node";
import { readLegacyCliPersonalProviderConfig } from "./legacy-cli-personal-provider-config-importer.js";

export interface ProcessProviderRegistryRuntimeOptions {
  /** Standalone Prompt CLI / TUI Your own own account certificate with the old configuration one-time import. */
  readonly standalone?: {
    readonly legacyCliUserConfigFilePath?: string;
  };
}

export async function startProcessProviderRegistryRuntime(
  env: Readonly<Record<string, string | undefined>>,
  options: ProcessProviderRegistryRuntimeOptions = {},
) {
  const paths = resolveNodeProviderRuntimePaths(env);
  if (!paths) {
    throw new Error("Lack of processes Provider Registry of Orvlet Built-in / Personal Config path");
  }
  const bundledFile = options.standalone
    ? env[ORVLET_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV]?.trim()
    : undefined;
  // The standalone CLI reads its packaged catalog (`bundledFile`, which may sit in a read-only
  // install) and keeps the active copy at the prepared path under the data directory. Locks, the
  // watcher and writes belong to the active copy only, never next to the packaged file.
  const runtime = new NodeProviderRegistryRuntime({
    ...paths,
    ...(bundledFile
      ? { orvletBuiltinFilePath: bundledFile, orvletBuiltinActiveFilePath: paths.orvletBuiltinFilePath }
      : {}),
    ...(options.standalone
      ? {
          importLegacy: () =>
            readLegacyCliPersonalProviderConfig((options.standalone?.legacyCliUserConfigFilePath
                ? { filePath: options.standalone.legacyCliUserConfigFilePath }
                : {})),
        }
      : {}),
  });
  try {
    await runtime.start();
    const snapshot = runtime.registryService.getSnapshot()!;
    const modelSelectionConfigRepository = new NodeModelSelectionConfigRepository({
      personalRepository: runtime.personalRepository,
    });
    try {
      const configuredDefaultModelSelection = await modelSelectionConfigRepository.read();
      return Object.freeze({
        providerRuntimeHeadersPort: undefined,
        dispose() {
          modelSelectionConfigRepository.dispose();
          runtime.dispose();
        },
        runtime,
        snapshot,
        modelSelectionConfigRepository,
        configuredDefaultModelSelection,
      });
    } catch (error) {
      modelSelectionConfigRepository.dispose();
      throw error;
    }
  } catch (error) {
    runtime.dispose();
    throw error;
  }
}
