import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export type ManagedRuntimePlatform = "darwin-arm64" | "linux-arm64" | "linux-x64";
export type ManagedRuntimeId = "node" | "python";

export interface ManagedRuntimeStatusEntry {
  id: ManagedRuntimeId;
  name: string;
  desiredVersion: string | null;
  installedVersion: string | null;
  healthy: boolean;
}

/** JSON-safe installed runtime state reported by the owning Host. */
export interface ManagedRuntimeStatus {
  supported: boolean;
  platform: ManagedRuntimePlatform | null;
  directory: string;
  runtimes: ManagedRuntimeStatusEntry[];
}

/** Host service contract for Settings' explicitly approved Node/Python installation flow. */
export interface IWorkspaceDependenciesManagedRuntimeService {
  getStatus(): Promise<ManagedRuntimeStatus>;
  install(): Promise<ManagedRuntimeStatus>;
  reset(): Promise<ManagedRuntimeStatus>;
}

export const IWorkspaceDependenciesManagedRuntimeService =
  createServiceDescriptor<IWorkspaceDependenciesManagedRuntimeService>(
    ServiceChannels.WorkspaceDependenciesManagedRuntimes,
  );
