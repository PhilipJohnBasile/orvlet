import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PlatformChannels } from "@orvlet/shared";
import { createSandboxCertificateAuthorityAccess } from "@orvlet/services/system/sandboxCertificateAuthority";
import { registerSandboxCertificateAuthorityIpc } from "../src/main/sandboxCertificateAuthorityIpc.js";

test("registerSandboxCertificateAuthorityIpc wires get/install/rotate/remove on Electron Main channels", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-main-ca-ipc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const keychain = join(root, "fixture.keychain-db");
  const trustedPems = new Set<string>();

  const handlers = new Map<string, () => Promise<unknown>>();
  registerSandboxCertificateAuthorityIpc(
    {
      handle(channel, listener) {
        handlers.set(channel, listener);
      },
    },
    () =>
      createSandboxCertificateAuthorityAccess({
        directory: join(root, "ca"),
        keychainPath: keychain,
        platform: "darwin",
        execSecurity: async (args) => {
          const cmd = args[0];
          if (cmd === "add-trusted-cert") {
            trustedPems.add(await readFile(args[args.length - 1]!, "utf8"));
            return { ok: true, stdout: "", stderr: "" };
          }
          if (cmd === "verify-cert") {
            const pem = await readFile(args[args.indexOf("-c") + 1]!, "utf8");
            return trustedPems.has(pem)
              ? { ok: true, stdout: "ok", stderr: "" }
              : { ok: false, stdout: "", stderr: "CSSMERR_TP_NOT_TRUSTED" };
          }
          if (cmd === "find-certificate") {
            return { ok: true, stdout: [...trustedPems].join("\n"), stderr: "" };
          }
          if (cmd === "remove-trusted-cert") {
            trustedPems.delete(await readFile(args[args.length - 1]!, "utf8"));
            return { ok: true, stdout: "", stderr: "" };
          }
          return { ok: false, stdout: "", stderr: `unexpected ${cmd}` };
        },
      }),
  );

  const get = handlers.get(PlatformChannels.GetSandboxCertificateAuthority)!;
  const install = handlers.get(PlatformChannels.InstallSandboxCertificateAuthority)!;
  const rotate = handlers.get(PlatformChannels.RotateSandboxCertificateAuthority)!;
  const remove = handlers.get(PlatformChannels.RemoveSandboxCertificateTrust)!;
  assert.ok(get && install && rotate && remove, "all 4 Sandbox CA IPC channels must be registered");

  const initial = (await get()) as { state: string };
  assert.equal(initial.state, "absent");

  const installed = (await install()) as { status: { state: string; fingerprintSha256?: string }; changed: boolean };
  assert.equal(installed.status.state, "trusted");
  assert.equal(installed.changed, true);

  const rotated = (await rotate()) as { status: { state: string; fingerprintSha256?: string }; changed: boolean };
  assert.equal(rotated.status.state, "trusted");
  assert.notEqual(rotated.status.fingerprintSha256, installed.status.fingerprintSha256);

  const removed = (await remove()) as { status: { state: string; trusted: boolean }; changed: boolean };
  assert.equal(removed.status.state, "present");
  assert.equal(removed.status.trusted, false);
  assert.equal(removed.changed, true);
});
