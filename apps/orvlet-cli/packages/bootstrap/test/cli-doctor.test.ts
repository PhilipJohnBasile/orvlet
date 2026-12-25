// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/cli-doctor.test.ts
// CLI facts for /doctor and /context (specs/context-and-doctor.md).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  createCliDoctorPorts,
  probeProviderEndpoint,
  readCliContextReportInput,
} from "../src/app/doctor.ts";

async function withServer(status: number, run: (origin: string, seen: string[]) => Promise<void>) {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url} auth=${request.headers.authorization ?? "-"}`);
    response.statusCode = status;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ data: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const provider = (baseUrl: string) => ({ id: "p", name: "P", baseUrl, local: true });

test("the provider probe sends no credential and reads the HTTP answer", async () => {
  await withServer(200, async (origin, seen) => {
    assert.deepEqual(await probeProviderEndpoint(provider(`${origin}/v1/`)), { ok: true });
    assert.deepEqual(seen, ["GET /v1/models auth=-"]);
  });
  await withServer(401, async (origin) => {
    const result = await probeProviderEndpoint(provider(`${origin}/v1`));
    assert.equal(result.ok, true);
    assert.match(result.ok ? (result.note ?? "") : "", /does not send your key/);
  });
  await withServer(404, async (origin) => {
    const result = await probeProviderEndpoint(provider(origin));
    assert.equal(result.ok ? "ok" : result.reason, "not-found");
  });
  // A closed port is unreachable.
  const closed = await new Promise<number>((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
  const result = await probeProviderEndpoint(provider(`http://127.0.0.1:${closed}/v1`));
  assert.equal(result.ok ? "ok" : result.reason, "unreachable");
  assert.deepEqual(await probeProviderEndpoint({ id: "x", name: "X", local: false }), {
    ok: false,
    reason: "invalid",
    message: "The provider has no base URL.",
  });
});

test("providers and the session model come from the CLI's registry", async () => {
  const ports = createCliDoctorPorts({
    configResult: { config: { storage: { dir: "/tmp" } } } as never,
    providerRegistry: {
      getView: () => ({
        revision: 1,
        providers: [
          { providerId: "llama", providerName: "llama.cpp", config: { api: { baseUrl: "http://127.0.0.1:8080/v1" } }, models: [] },
          { providerId: "cloud", config: { api: { baseUrl: "https://api.example.com/v1" } }, models: [] },
        ],
      }),
      validateSelection: (selection: { modelId: string }) =>
        selection.modelId === "qwen3" ? { ok: true } : { ok: false, code: "model-not-found" },
    } as never,
    runtime: { getSessionModelSelection: () => ({ providerId: "llama", modelId: "gone" }) } as never,
    workingDirectory: "/tmp",
    listMcpServers: async () => ({}),
  });
  assert.deepEqual(await ports.listProviders?.(), [
    { id: "llama", name: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1", local: true },
    { id: "cloud", name: "cloud", baseUrl: "https://api.example.com/v1", local: false },
  ]);
  assert.deepEqual(await ports.readDefaultModel?.(), {
    label: "llama/gone",
    issue: "the model is not available from its provider",
  });
  const disk = await ports.readDisk?.();
  assert.ok(disk && disk.freeBytes > 0);
});

test("/context reads the last request's window and breakdown from the projection", async () => {
  const input = await readCliContextReportInput({
    getProjection: async () =>
      ({
        contextUsed: 900,
        contextWindow: 200_000,
        lastRequestContextWindow: 8_192,
        contextUsageBreakdown: [{ source: "messages", chars: 100 }],
      }) as never,
  });
  assert.deepEqual(input, { usedTokens: 900, windowTokens: 8_192, breakdown: [{ source: "messages", chars: 100 }] });
});
