// Process-wide language server pool and per-app leases (specs/lsp.md "Ownership").

import { join } from "node:path";
import { LspServerPool, type LspToolLease } from "@orvlet/adapters/lsp";
import type { Logger, PluginLoadOutcome } from "@orvlet/contracts";
import {
  folderTrustFilePath,
  isLanguageServerFolderTrusted,
  watchFolderTrustFile,
} from "@orvlet/shared/language-servers-node";
import { resolvePluginLspServerSources } from "../plugins.js";

let processPool: LspServerPool | undefined;

export interface AcquireAppLspLeaseOptions {
  storageRoot: string;
  env: NodeJS.ProcessEnv;
  logger?: Logger;
  pluginOutcome: PluginLoadOutcome;
}

/**
 * One pool per agent process owns every language server; each app takes a lease and releases it
 * when its session closes. The first app's storage root and environment configure the pool.
 */
export function acquireAppLspLease(options: AcquireAppLspLeaseOptions): LspToolLease {
  if (!processPool) {
    // Servers run project code, so they start only in a folder with an explicit "trusted" decision
    // in this machine's folder trust file; revoking it (from any window) stops them (specs/lsp.md).
    const trustFilePath = folderTrustFilePath(options.env);
    const pool = new LspServerPool({
      userConfigPath: join(options.storageRoot, "lsp.json"),
      env: options.env,
      ...(options.logger ? { logger: options.logger } : {}),
      isWorkspaceTrusted: (workspace) =>
        isLanguageServerFolderTrusted({
          trustFilePath,
          workspacePath: workspace.workspaceRoot,
          ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
        }),
    });
    watchFolderTrustFile(trustFilePath, () => void pool.recheckTrust());
    processPool = pool;
  }
  return processPool.acquire({ pluginSources: resolvePluginLspServerSources(options.pluginOutcome) });
}
