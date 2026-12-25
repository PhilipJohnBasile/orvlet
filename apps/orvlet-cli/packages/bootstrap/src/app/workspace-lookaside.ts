// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { join } from "node:path";
import { WorkspaceLookasideOwner } from "@orvlet/shared/node/workspace-lookaside-owner";
import { prepareWorkspaceLookasideHttp, type LookasideWorkspacePort } from "@orvlet/adapters/model";
import { desktopHomeFor } from "./external-agent-keeping.js";

/** Local Host workspace supplier; reads the existing private settings owner on every admission. */
export function createWorkspaceLookasideSupplier(input: {
  env: NodeJS.ProcessEnv; workspacePath: string; workspaceIdentity?: string; remote: boolean;
}): LookasideWorkspacePort {
  const identity = input.workspaceIdentity?.trim() || input.workspacePath;
  const owner = new WorkspaceLookasideOwner({ settingsFile: join(desktopHomeFor(input.env), ".orvlet", "v2", "setting.json"),
    workspacePath: input.workspacePath, workspaceIdentity: identity, remote: input.remote });
  return {
    authority: async () => {
      const grant = await owner.grant();
      return grant ? { workspacePath: input.workspacePath, workspaceIdentity: identity, local: !input.remote,
        enabled: grant.enabled, consentEpoch: grant.consentEpoch } : undefined;
    },
    approvedText: async () => (await owner.grant())?.approvedText ?? [],
    prepare: prepareWorkspaceLookasideHttp,
    exchange: (request) => owner.exchange(request),
    close: () => owner.close(),
  };
}
