import assert from "node:assert/strict";
import test from "node:test";
import { resolveSnapshotHostCommand } from "../src/lib/sshHostCommandTarget.js";
import { buildRemoteTarget, type RemoteConnectionFormSnapshot } from "../src/lib/remoteConnectionWizard.js";

const snapshot: RemoteConnectionFormSnapshot = {
  kind: "ssh", host: "", port: "22", username: "", sshAuthMethod: "privateKey", password: "", privateKeyPath: "/fixtures/id_test",
  privateKeyPassphrase: "", wslDistro: "", dockerContainer: "",
};
const intl = { formatMessage: ({ id }: { id: string }) => id } as never;

test("without a command the form is unchanged and nothing runs", async () => {
  const result = await resolveSnapshotHostCommand(snapshot, "  ", { resolveSshHostCommand: async () => { throw new Error("must not run"); } });
  assert.deepEqual(result, { snapshot });
});

test("the host, port and user the command names replace the form's and build the target", async () => {
  const requests: unknown[] = [];
  const result = await resolveSnapshotHostCommand(snapshot, "pick-machine", {
    resolveSshHostCommand: async (request) => { requests.push(request); return { ok: true, host: "build-7.example.com", port: 2222, username: "me" }; },
  });
  assert.ok("snapshot" in result);
  assert.deepEqual(requests, [{ command: "pick-machine" }]);
  const built = buildRemoteTarget(intl, (result as { snapshot: RemoteConnectionFormSnapshot }).snapshot);
  assert.deepEqual(built.target && built.target.kind === "ssh" && [built.target.host, built.target.port, built.target.username, "hostCommand" in built.target], ["build-7.example.com", 2222, "me", false]);
});

test("a failing command or a missing desktop bridge connects nowhere", async () => {
  assert.deepEqual(await resolveSnapshotHostCommand(snapshot, "x", { resolveSshHostCommand: async () => ({ ok: false, error: "The host command failed (exit 3)." }) }), { error: "The host command failed (exit 3)." });
  assert.deepEqual(await resolveSnapshotHostCommand(snapshot, "x", {}), { error: "needs-desktop" });
  assert.deepEqual(await resolveSnapshotHostCommand({ ...snapshot, kind: "docker" }, "x", {}), { snapshot: { ...snapshot, kind: "docker" } });
});
