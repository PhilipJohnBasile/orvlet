// Config inheritance service contract (specs/config-inheritance.md). Each Host exposes it for the
// workspaces whose files it holds; the UI reaches a remote project's Host through scoped services.
import { ServiceChannels } from "@orvlet/shared";
import type {
  ConfigInheritanceSnapshot,
  ConfigInheritanceTarget,
  ConfigInheritanceUpdateRequest,
} from "@orvlet/shared/config-inheritance";
import { createServiceDescriptor } from "../descriptors.js";

export interface IConfigInheritanceService {
  /** Discovers the workspace's inherited config and returns every item with its status. */
  getWorkspaceInheritance(target: ConfigInheritanceTarget): Promise<ConfigInheritanceSnapshot>;
  /** Applies one switch or approval change and returns the new snapshot. */
  updateWorkspaceInheritance(request: ConfigInheritanceUpdateRequest): Promise<ConfigInheritanceSnapshot>;
}

export const IConfigInheritanceService = createServiceDescriptor<IConfigInheritanceService>(
  ServiceChannels.ConfigInheritance,
);
