// The renderer's remote workspace route (remoteWorkspaceSessionServices.ts) reads each listed service
// from the remote connection; the Host's remote service collection must register that service, or
// every call fails with an unknown channel (row 1589: remote task outputs showed "Could not load").
// Run with: pnpm exec tsx --test tests/remote-workspace-service-routes.row1589.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
// Served by the window Host itself, not the remote Host: Move to runner copies a local project over
// the SSH connection (registerRunnerHandoffHostService, specs/cloud-runner-sessions.md).
const WINDOW_HOST_SERVED = new Set(["runnerHandoffService"]);

const home = mkdtempSync(join(tmpdir(), "row1589-remote-scope-"));
process.env.ORVLET_DATA_BASE_DIR = home;
process.env.ORVLET_STORAGE_DIR = join(home, ".orvlet");
test.after(() => rmSync(home, { recursive: true, force: true }));

async function routedServiceNames(): Promise<string[]> {
  const renderer = await readFile(join(root, "packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts"), "utf8");
  return [...new Set([...renderer.matchAll(/remoteServices\.(\w+)/gu)].map((match) => match[1]!))];
}

test("every remote service the renderer routes is registered by the Host's remote collection", async () => {
  const host = await readFile(join(root, "packages/desktop/src/host/remoteWorkspaceServiceCollection.ts"), "utf8");
  const routed = await routedServiceNames();
  const registered = new Set([...host.matchAll(/register\(\s*(I\w+)/gu)].map((match) => match[1]!));
  assert.ok(routed.includes("taskOutputService"));
  const missing = routed.filter((name) => !WINDOW_HOST_SERVED.has(name) && !registered.has(`I${name[0]!.toUpperCase()}${name.slice(1)}`));
  assert.deepEqual(missing, []);
  // The window-Host services are registered on the same per-connection collection in index.ts.
  const index = await readFile(join(root, "packages/desktop/src/host/index.ts"), "utf8");
  assert.match(index, /registerRunnerHandoffHostService\(services, params\.target, backendConnection\.backend/u);
});

/** A remote connection's RPC proxies: any member is callable and every call returns another such value. */
function anyRpc(): unknown {
  const target = () => undefined;
  const proxy: unknown = new Proxy(target, {
    get: (_target, key) => (key === "then" ? undefined : proxy),
    apply: () => proxy,
  });
  return proxy;
}

test("the remote collection serves each routed service from the remote connection itself", async () => {
  const { createRemoteWorkspaceServiceCollection } = await import("../packages/desktop/src/host/remoteWorkspaceServiceCollection.ts");
  const services = await import("../packages/services/src/index.ts");
  const checked = ["artifactService", "reviewCommentService", "taskOutputService", "mediaPreviewService", "mediaCreationService", "mediaFinishingService", "videoProjectService"];
  const remote = new Map<string, object>(checked.map((name) => [name, { owner: `remote:${name}` }]));
  const connectionServices = new Proxy({}, { get: (_target, key) => remote.get(String(key)) ?? anyRpc() });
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
  for (const name of checked) {
    const descriptor = (services as Record<string, unknown>)[`I${name[0]!.toUpperCase()}${name.slice(1)}`];
    assert.ok(descriptor, name);
    assert.equal(scope.getOptional(descriptor as never), remote.get(name), name);
  }
  // Move to runner is not the remote Host's.
  assert.equal(scope.getOptional(services.IRunnerHandoffService), undefined);
});
