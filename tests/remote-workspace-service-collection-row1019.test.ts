// SPDX-License-Identifier: Apache-2.0
// Run with: pnpm exec tsx --test tests/remote-workspace-service-collection-row1019.test.ts
// Ledger row 1019, specs/workspace-dependencies-managed-runtimes-row-1019.md: the window Host's
// per-connection service scope for a remote workspace serves Settings > Workspace dependencies from
// the remote Host's own managed-runtime service, not from a channel the scope never registers (the
// renderer then timed out after 1 s on "workspace-dependencies-managed-runtimes").
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "row1019-remote-scope-"));
process.env.ORVLET_DATA_BASE_DIR = home;
process.env.ORVLET_STORAGE_DIR = join(home, ".orvlet");
test.after(() => rmSync(home, { recursive: true, force: true }));

const { createRemoteWorkspaceServiceCollection } = await import("../packages/desktop/src/host/remoteWorkspaceServiceCollection.ts");
const { IWorkspaceDependenciesManagedRuntimeService } = await import("../packages/services/src/index.ts");

/** A remote connection's RPC proxies: any member is callable and every call returns another such value. */
function anyRpc(): unknown {
  const target = () => undefined;
  const proxy: unknown = new Proxy(target, {
    get: (_target, key) => (key === "then" ? undefined : proxy),
    apply: () => proxy,
  });
  return proxy;
}

test("a remote workspace's Host scope routes managed runtimes to the remote Host", () => {
  const remoteRuntimes = { getStatus: async () => ({ owner: "remote" }), install: async () => ({}), reset: async () => ({}) };
  const connectionServices = new Proxy(
    {},
    { get: (_target, key) => (key === "workspaceDependenciesManagedRuntimeService" ? remoteRuntimes : anyRpc()) },
  );
  const passThrough = <T extends object>(service: T) => service;
  const scope = createRemoteWorkspaceServiceCollection({
    clientConfigService: anyRpc() as never,
    connectionServices: connectionServices as never,
    parentPort: null as never,
    createReportingRemoteOrvletTaskService: passThrough,
    createRemotePromptAttachmentTaskService: passThrough,
    createRemotePromptAttachmentSessionService: passThrough,
    promptAttachmentTransferService: anyRpc() as never,
    runtimePreferencesBridge: { onError: () => undefined },
  });
  assert.equal(scope.getOptional(IWorkspaceDependenciesManagedRuntimeService), remoteRuntimes);
});
