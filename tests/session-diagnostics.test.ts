// /context and /doctor report logic (specs/context-and-doctor.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildContextReport,
  DOCTOR_LSP_SERVERS,
  formatContextReport,
  formatDoctorReport,
  runDoctorChecks,
  summarizeDoctorReport,
  type DoctorPorts,
} from "../packages/shared/src/session-diagnostics.js";
import { BUILTIN_LSP_SERVERS } from "../apps/orvlet-cli/packages/adapters/src/lsp/builtin-servers.js";
import { BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES } from "../packages/shared/src/orvlet-slash-command-help.js";

test("the context split adds up to the measured total and maps runtime sources", () => {
  const report = buildContextReport({
    usedTokens: 10_000,
    windowTokens: 32_768,
    autoCompactThresholdTokens: 26_000,
    breakdown: [
      { source: "system_prompt", chars: 4_000 },
      { source: "meta_user_context", chars: 1_000 },
      { source: "system_tool_schemas", chars: 8_000 },
      { source: "mcp_tool_schemas", chars: 2_000 },
      { source: "instructions", chars: 3_000 },
      { source: "memory", chars: 1_000 },
      { source: "messages", chars: 21_000 },
      { source: "unknown_future_source", chars: 99_999 },
    ],
  });
  assert.ok(report);
  const byId = Object.fromEntries(report.categories.map((category) => [category.id, category.tokens]));
  assert.deepEqual(Object.keys(byId), ["system_prompt", "tools", "instructions", "memory", "skills", "conversation"]);
  assert.equal(Object.values(byId).reduce((sum, value) => sum + value, 0), 10_000);
  assert.equal(byId.skills, 0);
  assert.equal(byId.tools, 2_500);
  assert.equal(byId.instructions, 750);
  assert.equal(report.freeTokens, 22_768);
  assert.equal(report.autoCompactThresholdTokens, 26_000);
  const text = formatContextReport(report, { model: "llama/qwen3" });
  assert.match(text, /Used 10,000 of 32,768 tokens \(30\.5%\)/);
  assert.match(text, /Instructions\s+750/);
  assert.match(text, /Free\s+22,768/);
});

test("without a breakdown only the measured total is reported; bad input gives no report", () => {
  const report = buildContextReport({ usedTokens: 500, windowTokens: 1_000 });
  assert.ok(report);
  assert.deepEqual(report.categories, []);
  assert.match(formatContextReport(report), /No breakdown was reported/);
  assert.equal(buildContextReport({ usedTokens: 5, windowTokens: 0 }), undefined);
});

function fakePorts(overrides: Partial<DoctorPorts> = {}): DoctorPorts {
  return {
    platform: "darwin",
    listProviders: async () => [
      { id: "llama", name: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1", local: true },
      { id: "cloud", name: "Cloud", baseUrl: "https://api.example.com/v1", local: false },
    ],
    probeProvider: async (provider) =>
      provider.id === "llama"
        ? { ok: true, modelCount: 1 }
        : { ok: false, reason: "unauthorized", message: "401" },
    readDefaultModel: async () => ({ label: "llama.cpp / qwen3" }),
    readSandbox: async () => ({
      enforcement: "seatbelt",
      platform: "darwin",
      sandboxed: true,
      policyLabel: "Sandbox: Workspace write · network off",
    }),
    findExecutable: async (name) => (name === "git" || name === "clangd" ? `/usr/bin/${name}` : undefined),
    listMcpServers: async () => ({
      files: { status: "connected", toolCount: 4 },
      broken: { status: "failed", error: "spawn ENOENT" },
    }),
    readDisk: async () => ({ path: "/Users/me/.orvlet", freeBytes: 3 * 1024 ** 3, totalBytes: 500 * 1024 ** 3 }),
    ...overrides,
  };
}

test("doctor reports every area with fixes for problems", async () => {
  const report = await runDoctorChecks(fakePorts(), { now: () => 1_000 });
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get("provider:llama")?.status, "ok");
  assert.match(byId.get("provider:llama")?.detail ?? "", /lists 1 model/);
  assert.equal(byId.get("provider:cloud")?.status, "fail");
  assert.match(byId.get("provider:cloud")?.fix ?? "", /API key/);
  assert.equal(byId.get("default-model")?.status, "ok");
  assert.equal(byId.get("sandbox")?.status, "ok");
  assert.equal(byId.get("git")?.status, "ok");
  assert.equal(byId.get("gh")?.status, "warn");
  assert.match(byId.get("gh")?.fix ?? "", /brew install gh/);
  assert.equal(byId.get("lsp")?.status, "ok");
  assert.match(byId.get("lsp")?.detail ?? "", /clangd/);
  assert.equal(byId.get("mcp:files")?.status, "ok");
  assert.equal(byId.get("mcp:broken")?.status, "fail");
  assert.equal(byId.get("disk")?.status, "warn");
  assert.equal(summarizeDoctorReport(report), "2 problems and 2 warnings found.");
  const text = formatDoctorReport(report);
  assert.match(text, /nothing was uploaded/);
  assert.match(text, /\[fail\] Provider Cloud/);
  assert.match(text, /Fix: Enter a valid API key/);
});

test("doctor turns missing setup and failing ports into findings instead of throwing", async () => {
  const report = await runDoctorChecks(
    fakePorts({
      listProviders: async () => [],
      readDefaultModel: async () => null,
      readSandbox: async () => {
        throw new Error("settings unreadable");
      },
      findExecutable: async () => undefined,
      listMcpServers: undefined,
      readDisk: async () => ({ path: "/data", freeBytes: 100 * 1024 ** 2 }),
    }),
  );
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get("providers")?.status, "fail");
  assert.match(byId.get("providers")?.fix ?? "", /Settings → Models/);
  assert.equal(byId.get("default-model")?.status, "fail");
  assert.equal(byId.get("sandbox")?.status, "fail");
  assert.match(byId.get("sandbox")?.detail ?? "", /settings unreadable/);
  assert.equal(byId.get("git")?.status, "fail");
  assert.match(byId.get("git")?.fix ?? "", /xcode-select --install/);
  assert.equal(byId.get("lsp")?.status, "info");
  assert.equal(byId.get("mcp")?.status, "info");
  assert.match(byId.get("mcp")?.detail ?? "", /Not available/);
  assert.equal(byId.get("disk")?.status, "fail");
});

test("a provider probe that throws is reported for that provider only", async () => {
  const report = await runDoctorChecks(
    fakePorts({
      probeProvider: async (provider) => {
        if (provider.local) throw new Error("socket hang up");
        return { ok: true };
      },
    }),
  );
  const byId = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.get("provider:llama")?.status, "fail");
  assert.match(byId.get("provider:llama")?.detail ?? "", /socket hang up/);
  assert.equal(byId.get("provider:cloud")?.status, "ok");
});

test("sandbox findings: unavailable, available but off, broken settings", async () => {
  const check = async (facts: Awaited<ReturnType<NonNullable<DoctorPorts["readSandbox"]>>>) =>
    (await runDoctorChecks(fakePorts({ readSandbox: async () => facts }))).checks.find(
      (entry) => entry.id === "sandbox",
    );
  assert.equal(
    (await check({ enforcement: "none", platform: "linux", sandboxed: false, policyLabel: "No sandbox" }))?.fix,
    "Install bubblewrap (the `bwrap` command) to sandbox commands.",
  );
  assert.equal(
    (await check({ enforcement: "seatbelt", platform: "darwin", sandboxed: false, policyLabel: "No sandbox" }))?.status,
    "info",
  );
  assert.equal(
    (await check({ enforcement: "seatbelt", platform: "darwin", sandboxed: false, policyLabel: "x", error: "bad JSON" }))
      ?.status,
    "warn",
  );
});

test("the doctor's language server list matches the agent's built-in table", () => {
  assert.deepEqual(
    DOCTOR_LSP_SERVERS.map((server) => ({ name: server.name, binaries: [...server.binaries] })),
    BUILTIN_LSP_SERVERS.map((server) => ({ name: server.name, binaries: [...server.binaries] })),
  );
});

test("/context and /doctor are listed in the shared slash command help", () => {
  const names = BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES.map((entry) => entry.name);
  assert.ok(names.includes("context"));
  assert.ok(names.includes("doctor"));
});
