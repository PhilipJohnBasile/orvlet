import { resolveOrvletRuntimeEnv } from "@orvlet/shared";

type EffectiveNodeEnv = "development" | "production";

function resolveEffectiveNodeEnv(
  env: Record<string, string | undefined> = process.env,
): EffectiveNodeEnv {
  const runtimeEnv = resolveOrvletRuntimeEnv(env);
  // NODE_ENV comes from the user shell and the Node ecosystem; it is not used by Orvlet to make runtime decisions.
  // Only the explicit ORVLET_RUNTIME_ENV injected by the app/CLI is recognized here, avoiding NODE_ENV being lost in bash or a login shell.
  // for host/agent operation; when running tests, it is treated as normal mode, without enabling development debug logs.
  return runtimeEnv === "development" ? "development" : "production";
}

export function isEffectiveDevelopmentNodeEnv(
  env: Record<string, string | undefined> = typeof process === "undefined" ? {} : process.env,
): boolean {
  return resolveEffectiveNodeEnv(env) === "development";
}

/**
 * Whether this process may run code it finds relative to `process.cwd()`: the source-checkout agent
 * (`apps/orvlet-cli/packages/cli/dist/orvlet.cjs`) and the working-directory `bundled-agents`,
 * `bundled-resources` and `bundled-tools` candidates (specs/standalone-desktop.md, "Agent and helper
 * discovery never trusts the working directory of a packaged app"). Only a development runtime may:
 * the directory a packaged app was launched from can be any checkout, including an untrusted one.
 * Callers that know better (Electron Main, which does not carry ORVLET_RUNTIME_ENV) pass `explicit`.
 */
export function allowsWorkingDirectoryDiscovery(
  explicit?: boolean,
  env: Record<string, string | undefined> = typeof process === "undefined" ? {} : process.env,
): boolean {
  return explicit ?? isEffectiveDevelopmentNodeEnv(env);
}
