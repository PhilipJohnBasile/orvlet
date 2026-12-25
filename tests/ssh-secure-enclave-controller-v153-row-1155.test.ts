// Row 1155 controller ownership: settings commands expose only public SSH identity material and
// never replace the user's ordinary SSH_AUTH_SOCK.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createSshSecureEnclaveAgentController, SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV } from "../packages/desktop/src/main/sshSecureEnclave/controller.ts";
import type { SecureEnclaveIdentity, SecureEnclaveNativeHelper } from "../packages/desktop/src/main/sshSecureEnclave/nativeHelper.ts";

function identity(): SecureEnclaveIdentity {
  const point = Buffer.alloc(65, 0x42);
  point[0] = 4;
  return {
    id: "app.orvlet.ssh.secureenclave.00000000-0000-0000-0000-000000000001",
    publicKey: point,
    comment: "orvlet-secure-enclave:00000000-0000-0000-0000-000000000001",
  };
}

function bridge(): SecureEnclaveNativeHelper & { generated: number; closed: boolean } {
  let count = 0;
  return {
    generated: 0,
    closed: false,
    async list() { return count === 0 ? [] : [identity()]; },
    async generate() { count += 1; this.generated += 1; return identity(); },
    async sign() { return Buffer.from([0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01]); },
    async close() { this.closed = true; },
  };
}

test("settings generation uses the Main-owned socket and keeps SSH_AUTH_SOCK unchanged", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "se1155-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const oldAgent = process.env.SSH_AUTH_SOCK;
  const oldSecureAgent = process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV];
  delete process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV];
  t.after(() => {
    if (oldAgent === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = oldAgent;
    if (oldSecureAgent === undefined) delete process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV];
    else process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV] = oldSecureAgent;
  });

  const helper = bridge();
  const socketPath = join(home, "a.sock");
  const controller = createSshSecureEnclaveAgentController({ socketPath, helperPath: null, supported: true, helper });
  t.after(() => controller.close());
  await controller.start();
  const started = await controller.manage({ action: "list" });
  assert.equal(started.ok, true, started.ok ? undefined : started.error);
  assert.equal(process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV], socketPath);
  assert.equal(process.env.SSH_AUTH_SOCK, oldAgent, "the normal user agent remains untouched");

  const before = started;
  assert.deepEqual(before.ok && before.action === "list" ? before.keys : null, []);
  const generated = await controller.manage({ action: "generate" });
  assert.equal(generated.ok && generated.action === "generate" ? generated.key.id : "", identity().id);
  assert.equal(generated.ok && generated.action === "generate" ? generated.keys.length : 0, 1);
  assert.equal(helper.generated, 1);
  assert.equal(helper.closed, false);
  await controller.close();
  assert.equal(helper.closed, true);
  assert.notEqual(process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV], socketPath);
});

test("controller reports missing signed helper as unavailable without falling back", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "se1155u-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const controller = createSshSecureEnclaveAgentController({
    socketPath: join(home, "agent.sock"),
    helperPath: null,
    supported: true,
  });
  t.after(() => controller.close());
  const result = await controller.manage({ action: "list" });
  assert.equal(result.ok, false);
  assert.match(result.error, /not part of this installation/u);
  assert.equal(result.supported, false);
  assert.equal(result.canCreate, false);
  assert.equal(result.running, false);
});

test("controller refuses to create a key while Touch ID is unavailable and says why", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "se1155b-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const helper = Object.assign(bridge(), { availability: async () => ({ secureEnclave: true, biometry: false }) });
  const controller = createSshSecureEnclaveAgentController({ socketPath: join(home, "a.sock"), helperPath: null, supported: true, helper });
  t.after(() => controller.close());
  const listed = await controller.manage({ action: "list" });
  assert.equal(listed.ok, true);
  assert.equal(listed.canCreate, false);
  assert.match(listed.ok ? (listed.notice ?? "") : "", /Touch ID is not available/u);
  const generated = await controller.manage({ action: "generate" });
  assert.equal(generated.ok, false);
  assert.equal(helper.generated, 0, "no key was created");
});

test("controller on an unsupported platform never starts an agent", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "se1155c-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const helper = bridge();
  const controller = createSshSecureEnclaveAgentController({ socketPath: join(home, "a.sock"), helperPath: null, supported: false, helper });
  t.after(() => controller.close());
  const result = await controller.manage({ action: "generate" });
  assert.equal(result.ok, false);
  assert.equal(result.running, false);
  assert.equal(controller.running(), false);
  assert.equal(helper.generated, 0);
});
