import { join } from "node:path";

export function resolveOrvletBuiltinClientPlatform(): string {
  const target = process.platform;
  const arch =
    process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
  return `${target}-${arch}`;
}

/**
 * Final path segment of the active copy. It is a constant kept from earlier releases so existing copies are
 * reused; the built-in catalog is bundled and is not scoped to any endpoint.
 */
const ACTIVE_COPY_SEGMENT = "endpoint-local";

export interface OrvletBuiltinCachePathOptions {
  readonly environmentConfigRoot: string;
  readonly platform: string;
  readonly appVersion: string;
}

export interface OrvletBuiltinCachePaths {
  readonly activeFilePath: string;
}

/** Isolates the local active copy of the bundled built-in catalog by platform and app version. */
export function resolveOrvletBuiltinCachePaths(
  options: OrvletBuiltinCachePathOptions,
): OrvletBuiltinCachePaths {
  const platform = normalizeSegment(options.platform, "platform");
  const appVersion = normalizeSegment(options.appVersion, "appVersion");
  const directory = join(
    options.environmentConfigRoot,
    "runtime",
    "provider",
    platform,
    appVersion,
    ACTIVE_COPY_SEGMENT,
  );
  return { activeFilePath: join(directory, "orvlet-builtin.json") };
}

function normalizeSegment(value: string, name: string): string {
  const normalized = value.trim();
  if (!normalized || normalized === "." || normalized === ".." || /[\\/]/u.test(normalized)) {
    throw new Error(`Orvlet built-in ${name} is not a valid path segment`);
  }
  return normalized;
}
