declare const __ORVLET_BUILTIN_PROVIDER_CONFIG_JSON__: string | undefined;

interface MaterializeBundledOrvletBuiltinProviderConfigOptions {
  readonly environmentConfigRoot: string;
  readonly content: string;
}

/** Return the remote build server's Orvlet built-in provider config. */
export function readBundledOrvletBuiltinProviderConfig(): string {
  if (typeof __ORVLET_BUILTIN_PROVIDER_CONFIG_JSON__ !== "string") {
    throw new Error("Currently built unincorporated Orvlet Built-in Provider Config");
  }
  return __ORVLET_BUILTIN_PROVIDER_CONFIG_JSON__;
}

/**
 * Atomically copies the Orvlet Built-in Config as a fixed resource into its environment.
 * Removes the old process before upgrading; does not retain a growing history keyed by content hash.
 */
export async function materializeBundledOrvletBuiltinProviderConfig(
  options: MaterializeBundledOrvletBuiltinProviderConfigOptions,
): Promise<string> {
  const { materializeOrvletBuiltinProviderConfig } = await import("@orvlet/services/node");
  return materializeOrvletBuiltinProviderConfig(options);
}
