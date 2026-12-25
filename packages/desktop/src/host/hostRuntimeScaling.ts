// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Local Host boot and shutdown adapter for LocalHostRuntimeScalingController (specs/runtime-scaling.md, row 3302).
import { IExternalAgentService } from "@orvlet/services/external-agents";
import type { ServiceCollection } from "@orvlet/services/collection";
import {
  createLocalHostRuntimeScalingController,
  type GitSubprocessCache,
  type LocalHostRuntimeScalingController,
  type LocalHostRuntimeScalingControllerOptions,
} from "@orvlet/services/runtime-scaling";

export interface HostRuntimeScalingLogger {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
}

export interface CreateHostRuntimeScalingAdapterOptions {
  /** Optional pre-constructed scaling controller; when omitted, a fresh instance is created. */
  controller?: LocalHostRuntimeScalingController;
  /** Options forwarded when constructing a new `LocalHostRuntimeScalingController`. */
  controllerOptions?: LocalHostRuntimeScalingControllerOptions;
  /** Optional environment patch supplied during Local Host `init-local` startup. */
  runtimeProcessEnvPatch?: Readonly<Record<string, string | undefined>>;
  /** Optional logger for lifecycle or PATH refresh diagnostics. */
  logger?: HostRuntimeScalingLogger;
  /** The collection is created after boot. Never resolve through another window's Host. */
  getLocalServices?: () => ServiceCollection | null;
  /** Optional callback invoked when the live host PATH watcher detects a PATH or directory change. */
  onProviderPathRefresh?: LocalHostRuntimeScalingControllerOptions["onProviderPathRefresh"];
}

export interface HostRuntimeScalingAdapter {
  readonly controller: LocalHostRuntimeScalingController;
  readonly gitCache: GitSubprocessCache;
  readonly isStarted: boolean;
  readonly isDisposed: boolean;
  readonly watchedPathDirectories: string[];
  /**
   * Starts the underlying `LocalHostRuntimeScalingController` and applies any patched `PATH`.
   * Safe to call repeatedly; no-op once disposed.
   */
  boot(
    runtimeProcessEnvPatch?: Readonly<Record<string, string | undefined>>,
  ): LocalHostRuntimeScalingController;
  /** Alias for `boot()`. */
  start(
    runtimeProcessEnvPatch?: Readonly<Record<string, string | undefined>>,
  ): LocalHostRuntimeScalingController;
  /** Updates the watched host `PATH` string when active. */
  updateHostPath(nextPath: string): boolean;
  /** Idempotently tears down all timers, `FSWatcher` handles, caches, checkpoint lanes, and workers. */
  dispose(): void;
}

function resolveInitialHostPath(
  options: CreateHostRuntimeScalingAdapterOptions,
): string {
  if (typeof options.controllerOptions?.initialPath === "string") {
    return options.controllerOptions.initialPath;
  }
  const patchedPath = options.runtimeProcessEnvPatch?.PATH;
  if (typeof patchedPath === "string" && patchedPath.length > 0) {
    return patchedPath;
  }
  return process.env.PATH ?? "";
}

export function createHostRuntimeScalingAdapter(
  options: CreateHostRuntimeScalingAdapterOptions = {},
): HostRuntimeScalingAdapter {
  const initialPath = resolveInitialHostPath(options);
  const controllerOptions = options.controllerOptions ?? {};
  const processLauncher = controllerOptions.processLauncher;

  const controller =
    options.controller ??
    createLocalHostRuntimeScalingController({
      evictionSweepIntervalMs: 0,
      ...controllerOptions,
      initialPath,
      pathWatcher: {
        ...(options.getLocalServices ? { readHostPath: () => process.env.PATH ?? "" } : {}),
        ...controllerOptions.pathWatcher,
      },
      ...(processLauncher !== undefined ? { processLauncher } : {}),
      onProviderPathRefresh: async (reason) => {
        try {
          const service = options.getLocalServices?.()?.getOptional(IExternalAgentService);
          await service?.refreshMissingAgentCommands?.();
          await controllerOptions.onProviderPathRefresh?.(reason);
          await options.onProviderPathRefresh?.(reason);
        } catch (error) {
          options.logger?.warn?.("host runtime scaling PATH refresh callback failed", error);
        }
      },
    });

  const boot = (
    runtimeProcessEnvPatch?: Readonly<Record<string, string | undefined>>,
  ): LocalHostRuntimeScalingController => {
    if (controller.isDisposed) {
      return controller;
    }
    const nextPath = runtimeProcessEnvPatch?.PATH;
    if (typeof nextPath === "string" && nextPath.length > 0) {
      controller.updateHostPath(nextPath);
    }
    controller.start();
    return controller;
  };

  return {
    controller,
    get gitCache(): GitSubprocessCache {
      return controller.gitCache;
    },
    get isStarted(): boolean {
      return controller.isStarted;
    },
    get isDisposed(): boolean {
      return controller.isDisposed;
    },
    get watchedPathDirectories(): string[] {
      return controller.watchedPathDirectories;
    },
    boot,
    start: boot,
    updateHostPath(nextPath: string): boolean {
      return controller.updateHostPath(nextPath);
    },
    dispose(): void {
      if (controller.isDisposed) {
        return;
      }
      try {
        controller.dispose();
      } catch (error) {
        options.logger?.warn?.("host runtime scaling dispose failed", error);
      }
    },
  };
}

export function bootHostRuntimeScalingAdapter(
  options: CreateHostRuntimeScalingAdapterOptions = {},
): HostRuntimeScalingAdapter {
  const adapter = createHostRuntimeScalingAdapter(options);
  adapter.boot(options.runtimeProcessEnvPatch);
  return adapter;
}
