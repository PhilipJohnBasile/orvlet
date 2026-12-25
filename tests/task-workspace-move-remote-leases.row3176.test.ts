import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { buildRemoteWorkspaceIdentity } from "../packages/shared/src/remote-workspace-identity.js";
import { createWindowRemoteConnectionRegistry } from "../packages/desktop/src/host/windowRemoteConnectionRegistry.js";

const target = { kind: "ssh" as const, host: "builder.example", port: 22, username: "dev" };
async function fixture() {
  let connections = 0;
  const registry = createWindowRemoteConnectionRegistry({ createId: randomUUID, connect: async () => ({ services: { connection: ++connections }, dispose() {} }) });
  const open = async (workspacePath: string, chosen = target) => {
    const workspaceIdentity = buildRemoteWorkspaceIdentity(workspacePath, chosen);
    const session = await registry.connect({ requestId: randomUUID(), target: chosen, remoteAssets: {}, workspacePath, workspaceIdentity });
    return { workspacePath, workspaceIdentity, remoteSessionId: session.remoteSessionId };
  };
  const source = await open("/srv/a"), destination = await open("/srv/b");
  const services = registry.resolveScopedServices({ kind: "remote", ...source });
  return { registry, source, destination, services, open };
}

test("production registry UUID sessions share one SSH owner, while both leases remain independently fenced", async () => {
  const h = await fixture();
  try {
    assert.notEqual(h.source.remoteSessionId, h.destination.remoteSessionId);
    assert.equal(h.registry.getStats().connectionCount, 1);
    const admission = h.registry.admitTaskWorkspaceMove({ taskId: "a", source: h.source, destination: h.destination }, h.services);
    admission.assertCurrent();
    await h.registry.bindWorkspaceContext(h.destination);
    assert.throws(() => admission.assertCurrent(), /lease changed/u);
    const next = h.registry.admitTaskWorkspaceMove({ taskId: "a", source: h.source, destination: h.destination }, h.services);
    await h.registry.disposeSession(h.source.remoteSessionId);
    assert.throws(() => next.assertCurrent(), /lease changed/u);
  } finally { await h.registry.dispose(); }
});

test("same SSH authority on another actual connection, forged scopes and disposed destinations refuse", async () => {
  const h = await fixture();
  try {
    const other = await h.open("/srv/c", { ...target, privateKeyPath: "/tmp/another-fixture-key" } as typeof target);
    assert.throws(() => h.registry.admitTaskWorkspaceMove({ taskId: "a", source: h.source, destination: other }, h.services), /owning host connection/u);
    assert.throws(() => h.registry.admitTaskWorkspaceMove({ taskId: "a", source: h.source, destination: { ...h.destination, workspacePath: "/srv/wrong" } }, h.services));
    await h.registry.disposeSession(h.destination.remoteSessionId);
    assert.throws(() => h.registry.admitTaskWorkspaceMove({ taskId: "a", source: h.source, destination: h.destination }, h.services));
  } finally { await h.registry.dispose(); }
});
