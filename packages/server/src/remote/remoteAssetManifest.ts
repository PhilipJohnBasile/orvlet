import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";

/**
 * The remote asset release manifest written by `scripts/prepare-prebuilds.mjs` next to the local
 * release files (`manifest-<platform>-<arch>.json`). It is only ever read from local disk; its
 * component versions and SHA-256 identities decide whether a component must be re-uploaded.
 */
export interface RemoteAssetManifest {
  schemaVersion: number;
  appVersion: string;
  platformArch: string;
  components: RemoteAssetManifestComponent[];
}

export interface RemoteAssetManifestComponent {
  id: string;
  version: string;
  sha256: string;
  artifactPath: string;
  mount: string;
}

const REMOTE_COMPONENT_MOUNTS: Record<string, (platformArch: string) => readonly string[]> = {
  "server-bundle": () => ["server"],
  "node-runtime": (platformArch) => [`node/${platformArch}`],
  "node-pty": (platformArch) => [`node-pty/${platformArch}`],
  // Platform-independent orvlet.cjs + official plugins are staged once under `orvlet/`;
  // older releases duplicated them per platform under `orvlet/<platformArch>`.
  orvlet: (platformArch) => ["orvlet", `orvlet/${platformArch}`],
  bfs: (platformArch) => [`tools/${platformArch}/bfs`],
  ripgrep: (platformArch) => [`tools/${platformArch}/ripgrep`],
  ugrep: (platformArch) => [`tools/${platformArch}/ugrep`],
};

export function buildRemoteAssetManifestFileName(platformArch: string): string {
  return `manifest-${platformArch}.json`;
}

/**
 * Reads and validates the local release manifest. Returns null when the file does not exist;
 * throws when it exists but is not a manifest for this app version and platform.
 */
export async function readLocalRemoteAssetManifest(
  releaseDir: string,
  expectedAppVersion: string,
  expectedPlatformArch: string,
): Promise<RemoteAssetManifest | null> {
  const manifestPath = join(releaseDir, buildRemoteAssetManifestFileName(expectedPlatformArch));
  let content: string;
  try {
    content = await readFile(manifestPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  return parseRemoteAssetManifest(content, manifestPath, expectedAppVersion, expectedPlatformArch);
}

export function parseRemoteAssetManifest(
  content: string,
  sourceLabel: string,
  expectedAppVersion: string,
  expectedPlatformArch: string,
): RemoteAssetManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`[remote-assets] invalid manifest JSON in ${sourceLabel}: ${String(error)}`);
  }
  if (!isObjectRecord(parsed)) {
    throw new Error(`[remote-assets] invalid manifest in ${sourceLabel}: expected an object`);
  }

  const schemaVersion = readRequiredNumber(parsed, "schemaVersion", "manifest");
  if (schemaVersion !== 1) {
    throw new Error(
      `[remote-assets] unsupported manifest schemaVersion=${schemaVersion} in ${sourceLabel}`,
    );
  }
  const appVersion = readRequiredString(parsed, "appVersion", "manifest");
  if (appVersion !== expectedAppVersion) {
    throw new Error(
      `[remote-assets] manifest appVersion mismatch in ${sourceLabel}: expected=${expectedAppVersion}, actual=${appVersion}`,
    );
  }
  const platformArch = readRequiredString(parsed, "platformArch", "manifest");
  if (platformArch !== expectedPlatformArch) {
    throw new Error(
      `[remote-assets] manifest platformArch mismatch in ${sourceLabel}: expected=${expectedPlatformArch}, actual=${platformArch}`,
    );
  }
  if (!Array.isArray(parsed.components)) {
    throw new Error(`[remote-assets] manifest.components must be an array in ${sourceLabel}`);
  }

  const components: RemoteAssetManifestComponent[] = [];
  const seenIds = new Set<string>();
  for (const [index, rawComponent] of parsed.components.entries()) {
    const context = `manifest.components[${index}]`;
    if (!isObjectRecord(rawComponent)) {
      throw new Error(`[remote-assets] ${context} must be an object`);
    }
    const id = readRequiredString(rawComponent, "id", context);
    if (seenIds.has(id)) {
      throw new Error(`[remote-assets] duplicate component id in manifest: ${id}`);
    }
    seenIds.add(id);
    const resolveMount = REMOTE_COMPONENT_MOUNTS[id];
    if (!resolveMount) {
      // Older releases may list components this version no longer deploys.
      continue;
    }
    const version = readRequiredString(rawComponent, "version", context);
    const sha256 = readRequiredString(rawComponent, "sha256", context).toLowerCase();
    if (!/^[a-f0-9]{64}$/u.test(sha256)) {
      throw new Error(`[remote-assets] ${context}.sha256 is invalid`);
    }
    const mount = normalizeRelativePath(readRequiredString(rawComponent, "mount", context));
    const expectedMounts = resolveMount(expectedPlatformArch);
    if (!expectedMounts.includes(mount)) {
      throw new Error(
        `[remote-assets] ${context}.mount mismatch for ${id}: expected=${expectedMounts.join(" | ")}, actual=${mount}`,
      );
    }
    components.push({
      id,
      version,
      sha256,
      artifactPath: normalizeRelativePath(readRequiredString(rawComponent, "artifactPath", context)),
      mount,
    });
  }

  return { schemaVersion, appVersion, platformArch, components };
}

export function selectRemoteAssetManifestComponent(
  manifest: RemoteAssetManifest | null,
  componentId: string,
): RemoteAssetManifestComponent | null {
  return manifest?.components.find((component) => component.id === componentId) ?? null;
}

/**
 * Component versions carry a `+<sha-prefix>` content suffix; the remote version markers compare
 * only the semantic part, so the suffix is removed.
 */
export function resolveRemoteAssetComponentSemanticVersion(version: string): string {
  const plusIndex = version.lastIndexOf("+");
  if (plusIndex < 0 || plusIndex === version.length - 1) {
    return version;
  }
  const suffix = version.slice(plusIndex + 1).toLowerCase();
  return /^[a-f0-9]{12,64}$/u.test(suffix) ? version.slice(0, plusIndex) : version;
}

function normalizeRelativePath(rawPath: string): string {
  const normalized = posix.normalize(rawPath);
  if (
    rawPath.includes("\\") ||
    posix.isAbsolute(normalized) ||
    normalized.split("/").some((segment) => segment === ".." || segment === "." || !segment)
  ) {
    throw new Error(`[remote-assets] manifest path must be a plain relative path: ${rawPath}`);
  }
  return normalized;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRequiredString(value: Record<string, unknown>, key: string, context: string): string {
  const fieldValue = value[key];
  if (typeof fieldValue !== "string" || !fieldValue.trim()) {
    throw new Error(`[remote-assets] ${context}.${key} must be a non-empty string`);
  }
  return fieldValue.trim();
}

function readRequiredNumber(value: Record<string, unknown>, key: string, context: string): number {
  const fieldValue = value[key];
  if (typeof fieldValue !== "number" || !Number.isFinite(fieldValue)) {
    throw new Error(`[remote-assets] ${context}.${key} must be a finite number`);
  }
  return fieldValue;
}
