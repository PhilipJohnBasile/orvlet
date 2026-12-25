import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { parseGlobalArgs } from "../src/arguments.ts";
import { admitConfigOverrides, configOverrideInput } from "../src/config-overrides.ts";
import { run } from "../src/run.ts";
import { openHeadlessApp } from "../src/headless-app.ts";

test("all supported commands admit repeated overrides and retain -c continue", () => {
  for (const argv of [[], ["tui"], ["exec", "hi"], ["review"], ["-p", "hi"], ["--target", "hi"]]) {
    const parsed = parseGlobalArgs([
      ...argv,
      "--config",
      "network.timeout=2",
      "--disable",
      "mcp",
      "--enable",
      "skill",
      "-c",
    ]);
    assert.equal(parsed.values.continue, true);
    assert.equal(
      admitConfigOverrides(parsed.values, parsed.positionals[0] ?? "tui")?.network?.timeout,
      2,
    );
    assert.equal(configOverrideInput(parsed.values)?.disable?.[0], "mcp");
  }
});

test("review widening and unsupported domains/invocations refuse", () => {
  for (const argv of [
    ["review", "--config", 'permission.mode="yolo"'],
    ["doctor", "--disable", "memory"],
    ["app-server", "--disable", "mcp"],
    ["acp", "--config", "network.timeout=2"],
    ["tui", "--config", 'provider.apiKey="PRIVATE"'],
  ]) {
    const parsed = parseGlobalArgs(argv);
    assert.throws(() => admitConfigOverrides(parsed.values, parsed.positionals[0] ?? "tui"));
  }
});

test("invalid overrides fail the public router before any app, provider registry or model starts", async () => {
  for (const argv of [
    ["exec", "hi", "--config", "network.timeout=PRIVATE"],
    ["tui", "--disable", "telemetry"],
    ["review", "--config", 'permission.mode="edit"'],
    ["app-server", "--enable", "mcp"],
  ]) {
    const stdout = new PassThrough(),
      stderr = new PassThrough();
    let errors = "",
      starts = 0;
    stderr.on("data", (chunk) => {
      errors += chunk;
    });
    const code = await run(
      { argv, stdout, stderr, stdin: new PassThrough() } as never,
      {
        createOrvletApp: async () => {
          starts++;
          throw Error("must not create");
        },
        startProcessProviderRegistryRuntime: async () => {
          starts++;
          throw Error("must not start");
        },
      } as never,
    );
    assert.equal(code, 1);
    assert.equal(starts, 0);
    assert.doesNotMatch(errors, /PRIVATE/u);
  }
});

test("review app preserves plan-only runtime while passing validated settings to the existing factory", async () => {
  let captured: Record<string, unknown> | undefined;
  let closed = 0,
    disposed = 0;
  const opened = await openHeadlessApp({
    workingDirectory: "/unused-fixture",
    version: "test",
    options: {
      force: false,
      json: false,
      noColor: true,
      verbose: false,
      configOverrides: { assignments: ["network.timeout=7", 'permission.mode="plan"'] },
    },
    deps: {
      env: {},
      loadDotenv: () => ({}),
      startProcessProviderRegistryRuntime: async () => ({
        runtime: { registryService: {} },
        dispose: () => {
          disposed++;
        },
      }),
      createOrvletApp: async (options: Record<string, unknown>) => {
        captured = options;
        return {
          close: async () => {
            closed++;
          },
        };
      },
    } as never,
  });
  assert.ok(captured);
  assert.deepEqual(captured.configOverrides, {
    network: { timeout: 7 },
    permission: { mode: "plan" },
  });
  assert.equal((captured.runtimeConfig as { mode: string }).mode, "plan");
  const broker = captured.permissionBroker as {
    requestPermission(request: { toolName: string }): Promise<{ decision: string }>;
  };
  assert.equal((await broker.requestPermission({ toolName: "Bash" })).decision, "deny");
  await opened.close();
  assert.equal(closed, 1);
  assert.equal(disposed, 1);
});
