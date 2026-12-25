// SPDX-License-Identifier: Apache-2.0
// Run with: pnpm exec tsx --test tests/project-briefing-remote-routing.row1202.test.ts
// Ledger row 1202, specs/project-briefing.md: Catch me up for a remote workspace is built by the
// remote Host from its own repository. Before this, neither the window Host's per-connection scope
// nor the renderer's remote session services carried the briefing service, so the Local Host
// answered for the remote path and reported "This project is not a Git repository."
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "row1202-remote-briefing-"));
process.env.ORVLET_DATA_BASE_DIR = home;
process.env.ORVLET_STORAGE_DIR = join(home, ".orvlet");
test.after(() => rmSync(home, { recursive: true, force: true }));

const { createRemoteWorkspaceServiceCollection } = await import("../packages/desktop/src/host/remoteWorkspaceServiceCollection.ts");
const { buildRemoteWorkspaceSessionServices } = await import("../packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts");
const { IProjectBriefingService } = await import("../packages/services/src/index.ts");
const { collectBriefingGit } = await import("../packages/services/src/project-briefing/projectBriefingGit.ts");

/** A remote connection's RPC proxies: any member is callable and every call returns another such value. */
function anyRpc(): unknown {
  const target = () => undefined;
  const proxy: unknown = new Proxy(target, {
    get: (_target, key) => (key === "then" ? undefined : proxy),
    apply: () => proxy,
  });
  return proxy;
}

test("the window Host's remote scope serves Catch me up from the remote Host", () => {
  const remoteBriefings = { build: async () => ({ owner: "remote" }) };
  const connectionServices = new Proxy(
    {},
    { get: (_target, key) => (key === "projectBriefingService" ? remoteBriefings : anyRpc()) },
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
  assert.equal(scope.getOptional(IProjectBriefingService), remoteBriefings);
});

test("a remote workspace's renderer services build briefings on the remote Host, not the Local Host", () => {
  const base = {
    projectBriefingService: { owner: "base" },
    pullRequestWatchService: { owner: "base" },
  } as never;
  const remote = {
    projectBriefingService: { owner: "remote" },
    pullRequestWatchService: { owner: "remote" },
  } as never;
  const services = buildRemoteWorkspaceSessionServices(base, remote, { kind: "ssh" }) as unknown as Record<string, { owner: string }>;
  assert.equal(services.projectBriefingService?.owner, "remote");
});

test("a Host without Git says so instead of calling the folder not a repository", async () => {
  const git = await collectBriefingGit(async () => ({ code: -1, stdout: "", error: "Git was not found." }), "/home/dev/billing", Date.now() - 1000);
  assert.deepEqual(git, { available: false, reason: "Git was not found on the Host of this project." });
  const plain = await collectBriefingGit(async () => ({ code: 128, stdout: "", error: "fatal: not a git repository" }), "/tmp/x", Date.now() - 1000);
  assert.deepEqual(plain, { available: false, reason: "This project is not a Git repository." });
});
