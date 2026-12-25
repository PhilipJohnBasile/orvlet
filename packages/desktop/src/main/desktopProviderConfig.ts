import { app } from "electron";
import { join } from "node:path";

export function resolveOrvletBuiltinProviderConfigFilePath(options?: {
  readonly appPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly isPackaged?: boolean;
  readonly resourcesPath?: string;
}): string {
  const explicitPath = (options?.env ?? process.env)["ORVLET_BUILTIN_PROVIDER_CONFIG_FILE"]?.trim();
  if (explicitPath) return explicitPath;
  if (options?.isPackaged ?? app.isPackaged) {
    return join(
      options?.resourcesPath ?? process.resourcesPath,
      "config/provider/orvlet-builtin.json",
    );
  }
  // Development and packaging are the only online configuration source.
  const filename = "orvlet-builtin.json";
  return join(options?.appPath ?? app.getAppPath(), "../../config/provider", filename);
}
