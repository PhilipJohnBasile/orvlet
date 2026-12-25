import type { Logger } from "@orvlet/contracts";
import type { listOrvletPlugins } from "@orvlet/bootstrap";
import { createInterface } from "node:readline";
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import type { CliEnv } from "./env.js";

export type BootstrapModule = typeof import("@orvlet/bootstrap");
export type PluginListOutcome = ReturnType<typeof listOrvletPlugins>;
export type PluginListItem = PluginListOutcome["plugins"][number];
export type PluginDiagnostic = PluginListOutcome["diagnostics"][number];
export type PluginScope = "user" | "workspace";

/**
 * CLI Depending on the name → bootstrap Export Name: Tests injected false according to the name of dependence; production path by exporting fake load bootstrap,
 * avoid `orvlet plugins list` This light command is the whole bootstrap pull up in advance.
 */
export const BOOTSTRAP_EXPORTS = {
  addMarketplace: "addOrvletPluginMarketplace",
  createPluginScaffold: "createOrvletPluginScaffold",
  getPluginsOverview: "getOrvletPluginsOverview",
  installPlugin: "installOrvletMarketplacePlugin",
  listPlugins: "listOrvletPlugins",
  prunePluginDependencies: "pruneOrvletPluginDependencies",
  removeMarketplace: "removeOrvletPluginMarketplace",
  setPluginEnabled: "setOrvletPluginEnabled",
  uninstallPlugin: "uninstallOrvletMarketplacePlugin",
  updateMarketplace: "updateOrvletPluginMarketplace",
  updatePlugin: "updateOrvletMarketplacePlugin",
  validatePluginPath: "validateOrvletPluginPath",
} as const satisfies Record<string, keyof BootstrapModule>;

export type PluginDepName = keyof typeof BOOTSTRAP_EXPORTS;
export type PluginDepFn<K extends PluginDepName> =
  BootstrapModule[(typeof BOOTSTRAP_EXPORTS)[K]];

export type PluginsCommandOverrides = { [K in PluginDepName]?: PluginDepFn<K> };

export interface PluginsCommandDependencies extends PluginsCommandOverrides {
  cwd?: () => string;
  env?: CliEnv;
  logger?: Logger;
  loadBootstrapModule?: () => Promise<BootstrapModule>;
  projectConfigPath?: string;
  skipUserConfig?: boolean;
  userConfigPath?: string;
}

/** `orvlet plugins` flags are exclusive; they are passed to the top-level parser in run.ts after collection. */
export interface PluginsCommandFlags {
  all?: boolean;
  available?: boolean;
  keepData?: boolean;
  dryRun?: boolean;
  scope?: string;
  sparse?: readonly string[];
}

/** Parameter usage error: callers print the message + usage and exit with 1. */
export class PluginsUsageError extends Error {}

export function requireOne(rest: string[]): string {
  const [value] = rest;
  if (rest.length !== 1 || !value || value.trim().length === 0) throw new PluginsUsageError();
  return value.trim();
}

export async function resolveDep<K extends PluginDepName>(
  deps: PluginsCommandDependencies,
  key: K,
): Promise<PluginDepFn<K>> {
  const override = deps[key] as PluginDepFn<K> | undefined;
  if (override) return override;
  const bootstrap = deps.loadBootstrapModule ?? (() => import("@orvlet/bootstrap"));
  return (await bootstrap())[BOOTSTRAP_EXPORTS[key]] as PluginDepFn<K>;
}

export function baseOptions(deps: PluginsCommandDependencies) {
  return {
    env: deps.env ?? process.env,
    logger: deps.logger,
    projectConfigPath: deps.projectConfigPath,
    skipUserConfig: deps.skipUserConfig,
    userConfigPath: deps.userConfigPath,
    workingDirectory: (deps.cwd ?? process.cwd)(),
  };
}

export function resolveScope(value: string | undefined): PluginScope | undefined {
  if (value === undefined) return undefined;
  if (value === "user") return "user";
  if (value === "project") return "workspace";
  if (value === "local") {
    throw new PluginsUsageError("Scope 'local' is not supported by orvlet. Use: user, project");
  }
  throw new PluginsUsageError(`Invalid scope '${value}'. Use: user, project`);
}

export function splitPluginIdentifier(value: string): { name: string; marketplace?: string } {
  const at = value.lastIndexOf("@");
  if (at <= 0 || at === value.length - 1) return { name: value };
  return { name: value.slice(0, at), marketplace: value.slice(at + 1) };
}

export function hasErrors(diagnostics: readonly PluginDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === "error");
}

/** A bare name is resolved only if it is the unique match among (bundled + installed) plugins; duplicate names must be qualified with @marketplace. */
export async function resolveLoadedPluginId(
  deps: PluginsCommandDependencies,
  identifier: string,
): Promise<string> {
  if (splitPluginIdentifier(identifier).marketplace) return identifier;
  const outcome = (await resolveDep(deps, "listPlugins"))(baseOptions(deps));
  const matches = outcome.plugins.filter((plugin) => plugin.name === identifier);
  if (matches.length === 1 && matches[0]) return matches[0].id;
  if (matches.length > 1) throw ambiguousPluginError(matches.map((plugin) => plugin.id));
  throw new Error(`Plugin not found: ${identifier}`);
}

export function ambiguousPluginError(ids: string[]): Error {
  return new Error(`Plugin name is ambiguous, use <plugin>@<marketplace>: ${ids.join(", ")}`);
}

export function confirmUninstall(ctx: RunContext, pluginId: string): Promise<boolean> {
  return new Promise((resolvePrompt) => {
    const rl = createInterface({ input: ctx.stdin, output: ctx.stdout });
    rl.question(`Uninstall ${pluginId}? [y/N] `, (answer) => {
      rl.close();
      resolvePrompt(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

export function reportPluginsError(
  ctx: RunContext,
  options: GlobalOptions,
  error: unknown,
): number {
  const message = error instanceof Error ? error.message : String(error);
  ctx.stderr.write(`Error: ${message}\n`);
  if (options.verbose && error instanceof Error && error.stack) {
    ctx.stderr.write(`${error.stack}\n`);
  }
  return 1;
}
