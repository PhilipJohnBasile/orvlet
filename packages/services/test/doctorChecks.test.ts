// Host facts for /doctor (specs/context-and-doctor.md).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHostDoctorPorts, runHostDoctorChecks } from "../src/system/doctorChecks.js";
import { createSystemService } from "../src/system/systemService.js";

const providerView = {
  providers: [
    {
      providerId: "llama",
      providerName: "llama.cpp server",
      enabled: true,
      effectiveConfig: { api: { baseUrl: "http://127.0.0.1:8080/v1" } },
      models: [{ modelId: "qwen3", enabled: true }],
    },
    {
      providerId: "unsloth",
      providerName: "Unsloth",
      enabled: true,
      effectiveConfig: { api: { baseUrl: "http://127.0.0.1:8888/v1" } },
      models: [{ modelId: "off-model", enabled: false }],
    },
    {
      providerId: "disabled",
      providerName: "Off",
      enabled: false,
      effectiveConfig: { api: { baseUrl: "https://api.example.com/v1" } },
      models: [],
    },
  ],
};

test("providers are probed with the Host's model discovery and mapped to findings", async () => {
  const probed: string[] = [];
  const inspected: string[] = [];
  const report = await runHostDoctorChecks({
    getProviderView: async () => providerView,
    discoverModels: async (providerId) => {
      probed.push(providerId);
      return providerId === "llama"
        ? { ok: true, models: [{ kind: "chat" }, { kind: "embedding" }] }
        : { ok: false, error: { code: "unauthorized", message: "The endpoint rejected the API key." } };
    },
    isExecutableFile: async () => false,
    // Local runtimes: scripted here, so the test never reaches a real server on these ports.
    inspectRuntime: async (baseUrl) => {
      inspected.push(baseUrl);
      return baseUrl.includes(":8080")
        ? { kind: "llama.cpp", name: "llama.cpp", version: "b6000", health: "loading", problems: ["The server is still loading a model; requests wait until it is ready."], notes: [] }
        : undefined;
    },
    readHardware: async () => ({ platform: "darwin", chip: "Apple M3", memoryBytes: 64 * 1024 ** 3, appleSilicon: true }),
  });
  assert.deepEqual(probed.sort(), ["llama", "unsloth"]);
  assert.deepEqual(inspected.sort(), ["http://127.0.0.1:8080/v1", "http://127.0.0.1:8888/v1"]);
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get("provider:llama")?.status, "ok");
  assert.match(byId.get("provider:llama")?.detail ?? "", /lists 1 model\./);
  assert.equal(byId.get("provider:unsloth")?.status, "fail");
  assert.match(byId.get("provider:unsloth")?.detail ?? "", /API key was rejected or is missing/);
  assert.equal(byId.has("provider:disabled"), false);
  // Local runtimes and This Mac (specs/context-and-doctor.md).
  assert.equal(byId.get("runtime:llama")?.status, "warn");
  assert.match(byId.get("runtime:llama")?.detail ?? "", /^llama\.cpp b6000 at http:\/\/127\.0\.0\.1:8080\/v1, loading a model\./u);
  assert.equal(byId.has("runtime:unsloth"), false, "a server that does not answer is left to the provider check");
  assert.equal(byId.get("hardware")?.status, "ok");
  assert.match(byId.get("hardware")?.detail ?? "", /Apple M3, 64 GB unified memory\./u);
});

test("the default model check names the reason it cannot be used", async () => {
  const read = async (selection: { providerId: string; modelId: string } | undefined) =>
    createHostDoctorPorts(
      { getProviderView: async () => providerView, readDefaultModelSelection: async () => selection },
      {},
    ).readDefaultModel?.();
  assert.equal(await read(undefined), null);
  assert.deepEqual(await read({ providerId: "llama", modelId: "qwen3" }), { label: "llama.cpp server / qwen3" });
  assert.equal((await read({ providerId: "unsloth", modelId: "off-model" }))?.issue, "the model is turned off");
  assert.equal((await read({ providerId: "disabled", modelId: "x" }))?.issue, "its provider is turned off");
  assert.equal((await read({ providerId: "gone", modelId: "x" }))?.issue, "its provider is not set up");
});

test("executables are found on PATH and in the directories a GUI launch misses", async () => {
  const seen: string[] = [];
  const ports = createHostDoctorPorts(
    {
      env: { PATH: "/custom/bin" },
      homeDir: "/Users/me",
      isExecutableFile: async (path) => {
        seen.push(path);
        return path === "/opt/homebrew/bin/gh";
      },
    },
    {},
  );
  assert.equal(await ports.findExecutable?.("gh"), "/opt/homebrew/bin/gh");
  assert.deepEqual(seen, ["/custom/bin/gh", "/opt/homebrew/bin/gh"]);
});

test("MCP statuses are read for the workspace in status-only mode, and skipped without one", async () => {
  const requests: unknown[] = [];
  const listMcpStatuses = async (request: unknown) => {
    requests.push(request);
    return { statuses: { files: { status: "connected", toolCount: 2 } } };
  };
  const withWorkspace = createHostDoctorPorts({ listMcpStatuses }, { workspacePath: "/repo", workspaceIdentity: "id-1" });
  assert.deepEqual(await withWorkspace.listMcpServers?.(), { files: { status: "connected", toolCount: 2 } });
  assert.deepEqual(requests, [{ workspacePath: "/repo", workspaceIdentity: "id-1" }]);
  assert.equal(createHostDoctorPorts({ listMcpStatuses }, {}).listMcpServers, undefined);
});

test("the system service runs doctor checks with its own sandbox settings and data folder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-doctor-"));
  try {
    const service = createSystemService({
      platform: "darwin",
      commandSandboxSettingsPath: join(dir, "command-sandbox.json"),
      doctor: { dataDir: dir },
    });
    const report = await service.runDoctorChecks?.({ workspacePath: dir });
    assert.ok(report);
    const byId = new Map(report.checks.map((check) => [check.id, check]));
    assert.ok(byId.get("sandbox"));
    assert.notEqual(byId.get("sandbox")?.detail, "Not available in this client.");
    assert.match(byId.get("disk")?.detail ?? "", /free/);
    assert.equal(byId.get("providers")?.detail, "Not available in this client.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
