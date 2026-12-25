// Run with: pnpm exec tsx --test packages/services/test/acpRegistry.test.ts
// ACP Registry browse and install (specs/external-agents.md, "ACP Registry", row 3093) against a
// real loopback HTTP server: explicit refresh, confirmation gate, SHA-256, managed folder, removal.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listExternalAgents } from "@orvlet/shared/external-agents-node";
import { parseAcpRegistry, planRegistryInstall, registryPlatformKey } from "../src/external-agents/acpRegistry.js";
import { createExternalAgentService } from "../src/external-agents/externalAgentService.js";

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-acp-registry-"));
  const home = join(root, "home");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const src = join(root, "src");
  await mkdir(src, { recursive: true });
  await writeFile(join(src, "fake-agent"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const tarball = join(root, "fake-agent.tar.gz");
  execFileSync("tar", ["-czf", tarball, "-C", src, "fake-agent"]);
  const archive = await readFile(tarball);
  const sha = createHash("sha256").update(archive).digest("hex");
  const hits: string[] = [];
  let badSha = false;
  const server: Server = createServer((request, response) => {
    hits.push(request.url ?? "");
    if (request.url === "/registry.json") {
      const key = registryPlatformKey();
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          version: "1.0.0",
          agents: [
            {
              id: "fake-agent",
              name: "Fake Agent",
              version: "1.2.3",
              description: "A test agent",
              license: "MIT",
              distribution: {
                binary: { [key]: { archive: `http://127.0.0.1:${(server.address() as { port: number }).port}/fake.tar.gz`, cmd: "./fake-agent", args: ["--acp"], sha256: badSha ? "0".repeat(64) : sha } },
              },
            },
            { id: "unpinned", name: "Unpinned", distribution: { npx: { package: "some-pkg" } } },
          ],
        }),
      );
    } else if (request.url === "/fake.tar.gz") {
      response.end(archive);
    } else {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  const port = (server.address() as { port: number }).port;
  const env = { HOME: home, PATH: "/usr/bin:/bin" };
  const service = createExternalAgentService({ env, registryUrl: `http://127.0.0.1:${port}/registry.json` });
  return { home, env, service, hits, setBadSha: () => (badSha = true) };
}

test("the registry is fetched only on an explicit call", async (t) => {
  const { service, hits } = await fixture(t);
  await service.listAgents();
  assert.deepEqual(hits, [], "listing agents never contacts the registry");
  const registry = await service.fetchRegistry();
  assert.deepEqual(hits, ["/registry.json"]);
  assert.deepEqual(registry.agents.map((agent) => agent.id), ["fake-agent", "unpinned"]);
});

test("install needs confirmation, verifies SHA-256, lands in the managed folder and appears in the list", async (t) => {
  const { service, hits, home, env } = await fixture(t);
  await service.fetchRegistry();
  await assert.rejects(service.installRegistryAgent({ id: "fake-agent", confirmedDownload: false }), /Confirm the download/u);
  assert.ok(!hits.includes("/fake.tar.gz"), "no download before the confirmation");
  const list = await service.installRegistryAgent({ id: "fake-agent", confirmedDownload: true });
  const item = list.agents.find((agent) => agent.id === "fake-agent");
  assert.equal(item?.installed, true);
  assert.equal(item?.registry?.version, "1.2.3");
  assert.equal(item?.registry?.license, "MIT");
  const dir = join(home, ".orvlet", "cli", "agents", "fake-agent");
  assert.ok((await stat(join(dir, "fake-agent"))).isFile());
  assert.deepEqual(item?.args, ["--acp"]);
  assert.ok(item?.command?.startsWith(dir));
  assert.equal((await listExternalAgents(env)).agents.find((agent) => agent.id === "fake-agent")?.installed, true);
  // Removing the entry deletes the managed files and nothing else.
  await writeFile(join(home, ".orvlet", "cli", "agents", "keep.txt"), "keep");
  await service.removeCustomAgent({ id: "fake-agent" });
  await assert.rejects(stat(dir));
  assert.equal(await readFile(join(home, ".orvlet", "cli", "agents", "keep.txt"), "utf8"), "keep");
});

test("a SHA-256 mismatch discards the download and writes no entry", async (t) => {
  const { service, home, setBadSha } = await fixture(t);
  setBadSha();
  await service.fetchRegistry();
  await assert.rejects(service.installRegistryAgent({ id: "fake-agent", confirmedDownload: true }), /SHA-256/u);
  await assert.rejects(stat(join(home, ".orvlet", "cli", "agents", "fake-agent")));
  assert.equal((await service.listAgents()).agents.some((agent) => agent.id === "fake-agent"), false);
});

test("entries without a pinned version or platform download are not installable", () => {
  const registry = parseAcpRegistry({
    agents: [{ id: "a", name: "A", distribution: { npx: { package: "pkg" } } }, { id: "b", name: "B", version: "1.0.0", distribution: {} }, { bad: true }],
  });
  assert.equal(registry.agents.length, 2);
  assert.equal(registry.skipped.length, 1);
  assert.equal(planRegistryInstall(registry.agents[0]!, "darwin-aarch64").ok, false);
  assert.equal(planRegistryInstall(registry.agents[1]!, "darwin-aarch64").ok, false);
  const pinned = parseAcpRegistry({ agents: [{ id: "c", name: "C", distribution: { npx: { package: "@scope/pkg@2.0.1" } } }] }).agents[0]!;
  const plan = planRegistryInstall(pinned);
  assert.equal(plan.ok && plan.plan.version, "2.0.1");
});

test("a non-https download address is refused", async (t) => {
  const { service } = await fixture(t);
  const service2 = createExternalAgentService({ env: { HOME: "/nonexistent" }, registryUrl: "http://example.com/registry.json" });
  await assert.rejects(service2.fetchRegistry(), /must use https/u);
  await service.fetchRegistry();
});
