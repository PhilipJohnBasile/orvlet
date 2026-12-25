import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyShellEnvironmentSet,
  parseShellEnvironmentSetEntries,
  shellEnvironmentPolicySchema,
} from "../packages/shared/src/shell-environment.ts";
import { createCommandSandboxSettingsAccess } from "../packages/services/src/system/commandSandboxSettings.ts";
import { CommandSandboxSettingsStore } from "../apps/orvlet-cli/packages/adapters/src/sandbox/settings-store.ts";
import { buildExecutionEnv } from "../apps/orvlet-cli/packages/adapters/src/exec/execution-command.ts";
import { buildMcpStdioEnv } from "../apps/orvlet-cli/packages/adapters/src/mcp/network.ts";

test("literal maps validate names, exact values, limits and reserved runtime controls", () => {
  const literals = {
    NAME: " space\n$HOME ${TOKEN} $(not-a-command) = literal ",
    EMPTY: "",
    TOKEN: "explicit",
  };
  assert.deepEqual(shellEnvironmentPolicySchema.parse({ set: literals }), {
    inherit: "all",
    set: literals,
  });
  assert.deepEqual(
    parseShellEnvironmentSetEntries(
      Object.entries(literals).map(([name, value]) => ({ name, value })),
    ),
    { values: literals },
  );
  for (const name of [
    "",
    "a b",
    "A=B",
    "a*",
    "1NAME",
    "A".repeat(129),
    "__proto__",
    "constructor",
    "prototype",
    "ORVLET_RUNTIME_ENV",
    "orvlet_cua_plugin_authority",
    "ELECTRON_RUN_AS_NODE",
    "NODE_CHANNEL_FD",
    "NODE_CHANNEL_SERIALIZATION_MODE",
    "NODE_UNIQUE_ID",
  ]) {
    assert.equal(
      shellEnvironmentPolicySchema.safeParse({ set: Object.fromEntries([[name, "value"]]) })
        .success,
      false,
      name,
    );
  }
  for (const value of [true, 1, null, "a\0b", "a".repeat(8193), "✓".repeat(2731)]) {
    assert.equal(shellEnvironmentPolicySchema.safeParse({ set: { VALUE: value } }).success, false);
  }
  assert.equal(
    shellEnvironmentPolicySchema.safeParse({
      set: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`N${i}`, ""])),
    }).success,
    false,
  );
  assert.equal(
    shellEnvironmentPolicySchema.safeParse({
      set: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`N${i}`, "x".repeat(8192)])),
    }).success,
    false,
  );
  assert.match(
    parseShellEnvironmentSetEntries([
      { name: "X", value: "sensitive" },
      { name: "X", value: "private" },
    ]).error!,
    /once/,
  );
  const invalid = parseShellEnvironmentSetEntries([{ name: "X", value: "sensitive\0value" }]);
  assert.ok(invalid.error && !invalid.error.includes("sensitive"));
  assert.throws(() =>
    applyShellEnvironmentSet({}, { inherit: "all", set: { ORVLET_RUNTIME_ENV: "test" } }),
  );
});

test("literal policy values precede explicit call values and remain below managed controls", () => {
  const source = {
    PATH: "/usr/bin",
    KEEP: "inherited",
    TOKEN: "inherited secret",
    ORVLET_HTTP_PROXY: "http://managed:8000",
    ORVLET_TOOL_ENV_PASSTHROUGH_JSON: JSON.stringify({ HTTPS_PROXY: "http://captured:8000" }),
  };
  const policy = {
    inherit: "none" as const,
    exclude: ["TOKEN", "KEEP"],
    set: {
      KEEP: "policy",
      TOKEN: "authored",
      EMPTY: "",
      NODE_ENV: "test",
      HTTPS_PROXY: "http://literal:8000",
      PYTHONUTF8: "0",
    },
  };
  const env = buildExecutionEnv(undefined, { processEnv: source, environmentPolicy: policy });
  assert.equal(env.KEEP, "policy");
  assert.equal(env.TOKEN, "authored");
  assert.equal(env.EMPTY, "");
  assert.equal(env.NODE_ENV, "test");
  assert.equal(env.PYTHONUTF8, "1");
  assert.equal(env.HTTPS_PROXY, "http://managed:8000");
  assert.equal(env.ORVLET_TOOL_ENV_PASSTHROUGH_JSON, undefined);
  const overlay = buildExecutionEnv(
    { base: "empty", unset: ["TOKEN"], set: { KEEP: "call" } },
    { processEnv: source, environmentPolicy: policy },
  );
  assert.equal(overlay.KEEP, "call");
  assert.equal(overlay.TOKEN, undefined);
  assert.equal(overlay.EMPTY, "");
  const mcp = buildMcpStdioEnv({ env: source, environmentPolicy: policy });
  assert.equal(mcp.KEEP, "policy");
  assert.equal(mcp.TOKEN, "authored");
  assert.equal(mcp.HTTPS_PROXY, "http://managed:8000");
  assert.deepEqual(
    buildExecutionEnv(undefined, { processEnv: source }),
    buildExecutionEnv(undefined, {
      processEnv: source,
      environmentPolicy: { inherit: "all", set: {} },
    }),
  );
});

test("default/project literal maps persist, isolate remote identities and refresh without resetting other fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-env-set-store-"));
  try {
    const filePath = join(root, "policy.json");
    const access = createCommandSandboxSettingsAccess({ settingsPath: filePath });
    const base = { mode: "full-access" as const, network: "on" as const, autoApprove: false };
    await access.set({
      scope: "default",
      policy: { ...base, environment: { inherit: "core", set: { VALUE: "default" } } },
    });
    await access.set({
      scope: "project",
      workspacePath: root,
      workspaceIdentity: "ssh:alpha",
      policy: {
        ...base,
        environment: { inherit: "none", exclude: ["DROP"], set: { VALUE: "project", EMPTY: "" } },
      },
    });
    const store = new CommandSandboxSettingsStore({ settingsPath: filePath });
    assert.equal(
      (
        await store.resolveEnvironmentPolicy({
          workspaceRoot: root,
          workspaceIdentity: "ssh:alpha",
        })
      ).set?.VALUE,
      "project",
    );
    assert.equal(
      (await store.resolveEnvironmentPolicy({ workspaceRoot: root, workspaceIdentity: "ssh:beta" }))
        .set?.VALUE,
      "default",
    );
    const prior = await readFile(filePath, "utf8");
    await assert.rejects(
      access.set({
        scope: "default",
        policy: {
          ...base,
          environment: { inherit: "all", set: { ORVLET_RUNTIME_ENV: "forbidden" } },
        },
      }),
    );
    assert.equal(await readFile(filePath, "utf8"), prior);
    await access.set({
      scope: "project",
      workspacePath: root,
      workspaceIdentity: "ssh:alpha",
      policy: {
        ...base,
        environment: { inherit: "none", exclude: ["DROP"], set: { VALUE: "changed-value" } },
      },
    });
    const refreshed = await store.resolveEnvironmentPolicy({
      workspaceRoot: root,
      workspaceIdentity: "ssh:alpha",
    });
    assert.equal(refreshed.set?.VALUE, "changed-value");
    assert.deepEqual(refreshed.exclude, ["DROP"]);
    assert.deepEqual(
      (
        await createCommandSandboxSettingsAccess({ settingsPath: filePath }).get({
          workspacePath: root,
          workspaceIdentity: "ssh:alpha",
        })
      ).effective.policy.environment,
      refreshed,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
