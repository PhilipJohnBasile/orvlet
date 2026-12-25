export const ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV = "ORVLET_BUILTIN_PROVIDER_CONFIG_FILE";
export const ORVLET_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV =
  "ORVLET_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE";
export const ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV = "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE";
export const PERSONAL_PROVIDER_CONFIG_FILE_NAME = "provider_config.json";

export interface NodeProviderRuntimePaths {
  readonly orvletBuiltinFilePath: string;
  readonly personalFilePath: string;
}

export function createNodeProviderRuntimePathEnv(
  paths: NodeProviderRuntimePaths,
): Record<string, string> {
  return {
    [ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: paths.orvletBuiltinFilePath,
    [ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: paths.personalFilePath,
  };
}

export function resolveNodeProviderRuntimePaths(
  env: Readonly<Record<string, string | undefined>>,
): NodeProviderRuntimePaths | null {
  const orvletBuiltinFilePath = env[ORVLET_BUILTIN_PROVIDER_CONFIG_FILE_ENV]?.trim();
  const personalFilePath = env[ORVLET_PERSONAL_PROVIDER_CONFIG_FILE_ENV]?.trim();
  if (!orvletBuiltinFilePath && !personalFilePath) return null;
  if (!orvletBuiltinFilePath || !personalFilePath) {
    throw new Error(
      "Orvlet Built-in and Personal Provider Config The route must be provided simultaneously",
    );
  }
  return Object.freeze({ orvletBuiltinFilePath, personalFilePath });
}
