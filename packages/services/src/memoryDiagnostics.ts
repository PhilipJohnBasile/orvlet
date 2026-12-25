import type { IDisposable } from "@orvlet/rpc";
import {
  createMemoryDiagnosticsRegistry,
  type MemoryDiagnosticsProvider,
  type MemoryDiagnosticsRegistry,
} from "@orvlet/shared";

/**
 * Process-level memory diagnostics counter registration for services.
 *
 * Each service factory registers a provider on creation and unregisters it on disposeAll; the host collects once
 * every 60 seconds and writes to a local log. It is not put in the service interface to avoid exposing diagnostic methods over the RPC channel.
 */
export const memoryDiagnosticsRegistry: MemoryDiagnosticsRegistry =
  createMemoryDiagnosticsRegistry();

export function registerMemoryDiagnosticsProvider(
  name: string,
  provider: MemoryDiagnosticsProvider,
): IDisposable {
  return memoryDiagnosticsRegistry.register(name, provider);
}

export function collectServiceMemoryDiagnostics(): Record<string, number> {
  return memoryDiagnosticsRegistry.collect();
}
