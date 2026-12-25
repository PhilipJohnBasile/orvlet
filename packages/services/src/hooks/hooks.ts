import type { Hook, OrvletWorkspaceHookTrustGrantResult } from "@orvlet/shared";
import type { WorkspaceHookBundleSnapshotData } from "@orvlet/shared/workspace-hook-discovery";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface IHooksService {
  /**
   * Loads the workspace hooks configuration
   */
  loadHooks(params: { workspaceIdentity?: string; workspacePath: string }): Promise<{
    hooks: Hook[];
    hooksEnabled: boolean;
    workspaceHookSnapshot?: WorkspaceHookBundleSnapshotData;
    /** trust store document corrupted/unreadable is true (fail-closed: all hooks are treated as non-permanently trusted) */
    trustStoreCorrupt?: boolean;
  }>;

  /**
   * save hooks configuration
   */
  saveHooks(params: {
    workspaceIdentity?: string;
    workspacePath: string;
    hooks: Hook[];
  }): Promise<void>;

  /**
   * Pre-trust for a workspace hook with no task/session
   * It must be passed to the Agent authority's rediscovered canonical snapshot; service/UI is prohibited from writing directly to the store.
   */
  grantWorkspaceHookTrust?(params: {
    workspaceIdentity?: string;
    workspacePath: string;
    bundleDigest: string;
    hookDeclarationDigest: string;
  }): Promise<OrvletWorkspaceHookTrustGrantResult>;
}

export const IHooksService = createServiceDescriptor<IHooksService>(ServiceChannels.Hooks);
