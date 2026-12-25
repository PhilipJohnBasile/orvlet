// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/ssh-remote-provisioning.test.ts
// End-to-end check of the provider provisioning fix (c54fa82f): an SSH remote workspace connects
// and its first provider synchronization applies when the desktop's default model is a keyless
// local model server on 127.0.0.1 (specs/provider-credentials.md). Uses the unprivileged sshd harness
// with a scratch HOME and this branch's remote asset release (`pnpm prepare:remote-assets`).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { startTestSshd, withoutSshAgent } from "./support/unprivilegedSshd.ts";

// The remote release is keyed by the current release identity, read from the root manifest.
const RELEASE_VERSION = (
  await import("../scripts/release-version.mjs")
).resolveReleaseIdentity(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).appVersion as string;
(globalThis as { __ORVLET_VERSION__?: string }).__ORVLET_VERSION__ = RELEASE_VERSION;
const { createRemoteBackend } = await import("../packages/server/src/remote/create-backend.ts");
const { connectRemote } = await import("../packages/server/src/remote/connect.ts");
const { SshKnownHosts } = await import("../packages/shared/src/node.ts");
const { NodePersonalProviderConfigRepository } = await import("../packages/provider-node/src/index.ts");
const { createProviderProvisioningSource } = await import("../packages/services/src/model-provider/providerProvisioningSource.ts");

const RELEASE_DIR = join(resolve(import.meta.dirname, ".."), "packages", "desktop", "remote-assets", "releases", RELEASE_VERSION);
const enabled = process.env.ORVLET_TEST_SSHD === "1" && existsSync("/usr/sbin/sshd") && existsSync(RELEASE_DIR);

test("a remote workspace connects and syncs providers when the desktop default is a keyless local model server", { skip: !enabled, timeout: 300_000 }, async () => {
  const sshd = await startTestSshd();
  const desktopDir = await mkdtemp(join(tmpdir(), "orvlet-desktop-providers-"));
  let connection: Awaited<ReturnType<typeof connectRemote>> | undefined;
  try {
    await mkdir(join(sshd.home, ".orvlet", "v2"), { recursive: true });
    // The desktop's configuration: a keyless local model server on this Mac is the default, plus a
    // hosted provider without a saved credential.
    const desktopFile = join(desktopDir, "provider_config.json");
    await writeFile(
      desktopFile,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerOrder: ["desktop-local", "gateway"],
          providerConfigRules: {
            providerRules: [
              {
                providerId: "desktop-local",
                templateId: "local-openai-compatible",
                providerName: "Local server",
                enabled: true,
                config: { group: "standard-personal", api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:18080/v1" }, personalModelIds: ["qwen"] },
              },
              {
                providerId: "gateway",
                providerName: "Gateway",
                enabled: true,
                config: { group: "standard-personal", api: { type: "openai-chat-completions", baseUrl: "https://gateway.example/v1" }, personalModelIds: ["big"] },
              },
            ],
          },
          modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
          defaultModelSelection: { providerId: "desktop-local", modelId: "qwen" },
        },
      }),
    );
    const workspace = join(sshd.home, "project");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "README.md"), "# Remote\n");
    await withoutSshAgent(async () => {
      const backend = await createRemoteBackend(
        {
          kind: "ssh",
          host: "127.0.0.1",
          port: sshd.port,
          username: userInfo().username,
          privateKeyPath: sshd.clientKey,
          confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint: await sshd.fingerprint() }],
        },
        { hostKeys: { knownHosts: new SshKnownHosts({ orvletStorePath: join(sshd.dir, "orvlet-known_hosts"), readOnlyFiles: [] }) } },
      );
      connection = await connectRemote(backend, { localAssetReleaseDir: RELEASE_DIR, clientId: "provisioning-test" });
      const services = connection.services as typeof connection.services & {
        providerProvisioningTargetService: { apply(envelope: unknown): Promise<{ status: string; errorMessage?: string }> };
      };

      // The first synchronization, exactly as the desktop Host runs it on connect.
      const repository = new NodePersonalProviderConfigRepository({ filePath: desktopFile, pollingIntervalMs: false });
      const source = createProviderProvisioningSource({ personalRepository: repository, personalConfigFilePath: desktopFile });
      const result = await services.providerProvisioningTargetService.apply(await source.read(randomUUID()));
      assert.ok(result.status === "applied" || result.status === "already-applied", JSON.stringify(result));

      const remoteFile = JSON.parse(await readFile(join(sshd.home, ".orvlet", "v2", "provider_config.json"), "utf8"));
      const text = JSON.stringify(remoteFile);
      assert.ok(!text.includes("127.0.0.1:18080"), "the desktop's local model server is not copied to the remote");
      assert.ok(text.includes("gateway.example"), "the hosted provider is copied");
      assert.equal(remoteFile.config.defaultModelSelection, undefined, "the unreachable local default is not sent; the user picks a model on the remote");
      assert.deepEqual(remoteFile.config.providerOrder, ["gateway"]);

      // The connection stays usable after the first synchronization.
      const entries = await services.fileService.readdir({ path: workspace });
      assert.ok(entries.some((entry: { name: string }) => entry.name === "README.md"));
      const again = await services.providerProvisioningTargetService.apply(await source.read(randomUUID()));
      assert.equal(again.status, "applied", "a later synchronization applies too");

      // The remote side of the fix on its own: a copy that still names the local server as the
      // default (as a desktop without the source-side filter sends) applies, and the default the
      // remote cannot serve is dropped there instead of failing the sync.
      // The default names a model the remote registry does not have; a selection that only lacks a
      // reasoning level would be servable and kept (specs/provider-credentials.md).
      const unfiltered = JSON.parse(await readFile(desktopFile, "utf8")).config;
      unfiltered.defaultModelSelection = { providerId: "desktop-local", modelId: "not-on-the-remote" };
      const legacy = await services.providerProvisioningTargetService.apply({ schemaVersion: 1, syncId: randomUUID(), personalConfig: unfiltered });
      assert.equal(legacy.status, "applied", JSON.stringify(legacy));
      const afterLegacy = JSON.parse(await readFile(join(sshd.home, ".orvlet", "v2", "provider_config.json"), "utf8"));
      assert.equal(afterLegacy.config.defaultModelSelection, undefined, "the unservable default is dropped on the remote");
      assert.equal(afterLegacy.config.providerConfigRules.providerRules.length, 2, "providers are never removed by that step");
    });
  } finally {
    await connection?.disposeAndWait({ timeoutMs: 10_000 }).catch(() => undefined);
    await sshd.stop();
    await rm(desktopDir, { recursive: true, force: true });
  }
});
