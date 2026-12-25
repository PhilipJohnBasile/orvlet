import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import { ORVLET_AGENT_RUNTIME } from "@orvlet/shared";
import { allowsWorkingDirectoryDiscovery } from "./nodeEnv.js";
import { withinCheckout } from "./checkoutRoot.js";

export interface OrvletAgentRuntimeLookupOptions {
  /**
   * Include the `process.cwd()`-relative candidates. Defaults to a development runtime; a packaged app
   * never uses them (specs/standalone-desktop.md, "Agent and helper discovery").
   */
  workingDirectoryDiscovery?: boolean;
}

const packagedResourcesPath =
  typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === "string"
    ? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    : null;

function resolveExistingPath(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolvePlatformScopedBundledAgentRoots(
  moduleDir: string | undefined,
  workingDirectoryDiscovery: boolean,
): Array<string | null> {
  const platformKey = `${process.platform}-${process.arch}`;
  return [
    // dev:web starts through `pnpm --filter @orvlet/server dev`, so cwd is packages/server. The agent resources
    // may live under the desktop package or the repository root in bundled-agents/<platform>; desktop, web and
    // server share this one candidate list. The working directory is trusted only in development.
    ...(workingDirectoryDiscovery
      ? withinCheckout([
          resolvePath(process.cwd(), "bundled-agents", platformKey),
          resolvePath(process.cwd(), "packages", "desktop", "bundled-agents", platformKey),
          resolvePath(process.cwd(), "..", "desktop", "bundled-agents", platformKey),
        ])
      : []),
    moduleDir ? resolvePath(moduleDir, "..", "..", "desktop", "bundled-agents", platformKey) : null,
    moduleDir ? resolvePath(moduleDir, "..", "..", "bundled-agents", platformKey) : null,
  ];
}

function resolveLegacyBundledResourceRoots(
  moduleDir: string | undefined,
  workingDirectoryDiscovery: boolean,
): Array<string | null> {
  return [
    ...(workingDirectoryDiscovery
      ? withinCheckout([
          resolvePath(process.cwd(), "bundled-resources"),
          resolvePath(process.cwd(), "packages", "desktop", "bundled-resources"),
          resolvePath(process.cwd(), "..", "desktop", "bundled-resources"),
        ])
      : []),
    moduleDir ? resolvePath(moduleDir, "..", "..", "desktop", "bundled-resources") : null,
    moduleDir ? resolvePath(moduleDir, "..", "..", "bundled-resources") : null,
  ];
}

export function findOrvletAgentRuntimeBinary(
  options: OrvletAgentRuntimeLookupOptions = {},
): string | null {
  const runtime = ORVLET_AGENT_RUNTIME;
  const entrySegments = runtime.resolveEntrySegments(process.platform);
  const resourceSegments = [runtime.bundledResourceDir, ...entrySegments];
  const envPath = process.env[runtime.binaryEnvVar]?.trim();
  if (envPath && existsSync(envPath)) {
    return envPath;
  }

  // import.meta.dirname is undefined inside the packaged CJS bundle (orvlet-server.cjs); passing it to resolvePath
  // would throw '"paths[0]" argument must be of type string', so module-relative candidates are built only when it exists.
  const moduleDir: string | undefined = import.meta.dirname;
  const workingDirectoryDiscovery = allowsWorkingDirectoryDiscovery(options.workingDirectoryDiscovery);
  const platformScopedRoots = resolvePlatformScopedBundledAgentRoots(moduleDir, workingDirectoryDiscovery);
  const legacyRoots = resolveLegacyBundledResourceRoots(moduleDir, workingDirectoryDiscovery);

  const candidates = [
    packagedResourcesPath ? resolvePath(packagedResourcesPath, ...resourceSegments) : null,
    resolvePath(homedir(), ".orvlet", "server", "agents", ...resourceSegments),
    ...platformScopedRoots.map((root) =>
      root ? resolvePath(root, runtime.bundledResourceDir, ...entrySegments) : null,
    ),
    ...legacyRoots.map((root) => (root ? resolvePath(root, ...resourceSegments) : null)),
  ];
  return resolveExistingPath(candidates);
}

/**
 * Finds the agent JS bundle (resources/orvlet/orvlet.cjs).
 * The packaged desktop app runs this bundle with its embedded Electron Node runtime instead of a separate Node binary.
 * The candidate list mirrors findOrvletAgentRuntimeBinary; only the entry switches to the platform-independent nodeBundleEntryFile.
 * The binary environment override is not consulted here: it points at a native binary, which is a different artifact.
 */
export function findOrvletAgentRuntimeNodeBundle(
  options: OrvletAgentRuntimeLookupOptions = {},
): string | null {
  const runtime = ORVLET_AGENT_RUNTIME;
  const entrySegments = runtime.resolveNodeBundleSegments();
  const resourceSegments = [runtime.bundledResourceDir, ...entrySegments];

  // As in findOrvletAgentRuntimeBinary, import.meta.dirname is undefined in the packaged CJS bundle, so
  // module-relative candidates are built only when it exists.
  const moduleDir: string | undefined = import.meta.dirname;
  const workingDirectoryDiscovery = allowsWorkingDirectoryDiscovery(options.workingDirectoryDiscovery);
  const platformScopedRoots = resolvePlatformScopedBundledAgentRoots(moduleDir, workingDirectoryDiscovery);
  const legacyRoots = resolveLegacyBundledResourceRoots(moduleDir, workingDirectoryDiscovery);

  const candidates = [
    packagedResourcesPath ? resolvePath(packagedResourcesPath, ...resourceSegments) : null,
    resolvePath(homedir(), ".orvlet", "server", "agents", ...resourceSegments),
    ...platformScopedRoots.map((root) =>
      root ? resolvePath(root, runtime.bundledResourceDir, ...entrySegments) : null,
    ),
    ...legacyRoots.map((root) => (root ? resolvePath(root, ...resourceSegments) : null)),
  ];
  return resolveExistingPath(candidates);
}
