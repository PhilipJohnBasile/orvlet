import assert from "node:assert/strict";
import test from "node:test";
import { resolveAppWorkspaceRpcTarget } from "../src/app-shell/workspaceRpcTarget.js";
import { comparisonSourceTarget } from "../src/document-comparison/documentComparisonSource.js";

test("App target preserves the active opaque lease while normalizing identity", () => {
  const remoteTarget = { kind: "owned-existing-target" };
  const target = resolveAppWorkspaceRpcTarget({
    activeTarget: { workspaceIdentity: " remote:A ", remoteSessionId: " A ", remoteTarget },
    explicitWorkspaceIdentity: "remote:B", explicitRemoteSessionId: "B",
  });
  assert.equal(target.workspaceIdentity, "remote:A");
  assert.equal(target.remoteSessionId, " A ");
  assert.equal(target.remoteTarget, remoteTarget);
  const source = comparisonSourceTarget({ filePath: "source.txt", status: "done", values: [] },
    [{ name: "source.txt", path: "/same/source.txt", relativePath: "source.txt", type: "file" }],
    { workspacePath: "/same", ...target });
  assert.equal(source?.workspaceIdentity, "remote:A");
  assert.equal(source?.workspaceRemoteSessionId, " A ");
});

test("absent active identity/lease retain the exact existing explicit fallback", () => {
  const target = resolveAppWorkspaceRpcTarget({ activeTarget: { workspaceIdentity: "  ", remoteSessionId: " \t " },
    explicitWorkspaceIdentity: " remote:B ", explicitRemoteSessionId: " B " });
  assert.equal(target.workspaceIdentity, "remote:B");
  assert.equal(target.remoteSessionId, " B ");
  assert.equal(resolveAppWorkspaceRpcTarget({ activeTarget: { remoteSessionId: " \n" } }).remoteSessionId, undefined);
});

test("equal paths and whitespace-distinct nonempty leases remain distinct", () => {
  const leases = ["A", " A ", " B "];
  assert.deepEqual(leases.map(remoteSessionId => resolveAppWorkspaceRpcTarget({ activeTarget: { workspaceIdentity: "remote:A", remoteSessionId } }).remoteSessionId), leases);
});
