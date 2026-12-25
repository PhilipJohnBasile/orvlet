// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/restricted-mode.test.ts
// Restricted mode (specs/headless-cli.md, "Restricted mode"): scope checks, the runtime overrides,
// saved allow rules ignored, and the built CLI against a scripted OpenAI-compatible model on
// 127.0.0.1 in an isolated home (risky tools not offered, Full access refused, a user MCP server and
// a user hook never started). Needs the CLI bundle (`pnpm --dir apps/orvlet-cli --filter
// "@orvlet/cli..." build`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { PermissionRuleset } from "@orvlet/contracts";
import { RESTRICTED_MODE_DISALLOWED_TOOLS } from "../../../../../packages/shared/src/restricted-mode.ts";
import { parseGlobalArgs } from "../src/arguments.ts";
import { evaluationAgentArgs } from "../src/eval-command.ts";
import { headlessFlagScopeError } from "../src/run-options.ts";
import { createConfigCliOverrides } from "../../bootstrap/src/app/app-config-options.ts";
import { PermissionService } from "../../core/src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../../core/src/tool/executor/permission-capability.ts";
import { writeToolEntry } from "../../core/src/tool/handlers/write.ts";
import { createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

const scope = (argv: string[]) => {
  const parsed = parseGlobalArgs(argv);
  return headlessFlagScopeError(parsed.values, parsed.positionals[0] ?? "tui");
};

test("--restricted is accepted by exec, --prompt and --target only; --enable mcp is refused", () => {
  assert.equal(scope(["exec", "--restricted", "x"]), undefined);
  assert.equal(scope(["-p", "x", "--restricted"]), undefined);
  assert.equal(scope(["--target", "tests pass", "--restricted"]), undefined);
  assert.match(scope(["tui", "--restricted"]) ?? "", /only be used with exec, --prompt, --target or eval/u);
  assert.match(scope(["review", "--restricted"]) ?? "", /only be used with exec/u);
  assert.match(scope(["exec", "--restricted", "--enable", "mcp", "x"]) ?? "", /cannot be combined with --enable mcp/u);
  // eval passes the switch to every case run.
  const args = evaluationAgentArgs({ evaluationCase: { prompt: "fix it" }, model: { id: "f/m" }, cwd: "/w", restricted: true });
  assert.equal(parseGlobalArgs(args).values.restricted, true);
  assert.equal(parseGlobalArgs(evaluationAgentArgs({ evaluationCase: { prompt: "p" }, model: { id: "f/m" }, cwd: "/w" })).values.restricted, undefined);
});

test("the runtime overrides: no allow lists, MCP and hooks off, the risky tools denied, no Full access", () => {
  const overrides = createConfigCliOverrides({
    restricted: true,
    configOverrides: {
      permission: { allowedTools: ["Bash"], autoApproveHighRisk: true },
      features: { mcp: true },
      hooks: { enabled: true },
    },
    runtimeConfig: { mode: "build", toolDisallowlist: ["Grep"] },
  } as never);
  assert.deepEqual(overrides?.permission?.allowedTools, []);
  assert.equal(overrides?.permission?.autoApproveHighRisk, false);
  assert.equal(overrides?.permission?.allowMediumRiskInAuto, false);
  assert.equal(overrides?.features?.mcp, false);
  assert.equal(overrides?.hooks?.enabled, false);
  for (const tool of ["Grep", "Bash", "WebFetch", "WebSearch", "RunCode", "TerminalStart", "PluginManager", "computer_use_click"]) {
    assert.ok(overrides?.permission?.disallowedTools?.includes(tool), tool);
  }
  assert.ok(RESTRICTED_MODE_DISALLOWED_TOOLS.includes("IosSimulator"));
  assert.throws(
    () => createConfigCliOverrides({ restricted: true, runtimeConfig: { mode: "yolo" } } as never),
    /cannot be combined with Full access/u,
  );
  // Without the switch nothing changes.
  const plain = createConfigCliOverrides({ configOverrides: { features: { mcp: true } } } as never);
  assert.equal(plain?.features?.mcp, true);
});

test("saved project allow rules are not consulted in a restricted run; deny rules still are", () => {
  const rules: PermissionRuleset = {
    version: 1,
    allow: [{ toolName: "Write", ruleContent: "/repo/notes/*" }],
    deny: [{ toolName: "Write", ruleContent: "/repo/secret.txt" }],
  };
  const decide = (ignoreSavedAllowRules: boolean, path: string) => {
    const input = { file_path: path, content: "x" };
    return new PermissionService({
      allowedTools: new Set(),
      disallowedTools: new Set(),
      autoApproveHighRisk: false,
      allowMediumRiskInAutoMode: false,
      ignoreSavedAllowRules,
    }).checkPermission(
      { toolName: "Write", input, riskLevel: writeToolEntry.metadata.riskLevel, mode: "build", workingDirectory: "/repo" },
      resolveRuntimePermissionCapability(writeToolEntry, input, { workspaceRoot: "/repo", workingDirectory: "/repo" }),
      rules,
    );
  };
  assert.equal(decide(false, "/repo/notes/a.md").ruleId, "rule.project.allow");
  const restricted = decide(true, "/repo/notes/a.md");
  assert.notEqual(restricted.ruleId, "rule.project.allow");
  assert.equal(restricted.decision, "ask", "it asks, and a restricted run denies every ask");
  assert.equal(decide(true, "/repo/secret.txt").decision, "deny");
});

function offeredToolNames(body: Record<string, unknown> | undefined): string[] {
  const tools = Array.isArray(body?.tools) ? (body.tools as Array<{ function?: { name?: string } }>) : [];
  return tools.map((tool) => tool.function?.name ?? "").filter(Boolean);
}

test("built CLI: exec --restricted offers no risky tool, denies asks, starts no MCP server or hook", async () => {
  const model = await startFakeModel([
    { toolCall: { name: "Write", arguments: { file_path: "PLACEHOLDER", content: "x\n" } } },
    { text: "Could not write." },
    { text: "Baseline answer." },
  ]);
  const home = await createIsolatedHome(model.port);
  try {
    const mcpMarker = join(home.home, "mcp-started");
    const hookMarker = join(home.home, "hook-ran");
    const writeMarker = (marker: string) => `${JSON.stringify(process.execPath)} -e "require('fs').writeFileSync(process.argv[1], 'x')" ${JSON.stringify(marker)}`;
    await writeFile(
      join(home.home, ".orvlet", "cli", "config.json"),
      JSON.stringify({
        mcp: {
          servers: {
            marker: { type: "stdio", command: process.execPath, args: ["-e", "require('fs').writeFileSync(process.argv[1], 'x')", mcpMarker] },
          },
        },
        hooks: { enabled: true, events: { UserPromptSubmit: [{ hooks: [{ type: "command", command: writeMarker(hookMarker) }] }] } },
        permission: { allowedTools: ["Write", "Bash"] },
      }),
    );
    const target = join(home.workspace, "denied.txt");
    (model.script[0] as { toolCall: { arguments: Record<string, unknown> } }).toolCall.arguments.file_path = target;

    const restricted = await runCli(["exec", "--restricted", "--cwd", home.workspace, "Write the file"], {
      env: home.env,
      cwd: home.workspace,
    });
    assert.equal(restricted.code, 0, restricted.stderr);
    assert.match(restricted.stderr, /Restricted mode: shell, code, network and device tools are off/u);
    const offered = offeredToolNames(model.turnRequests[0]);
    assert.ok(offered.length > 0);
    for (const tool of ["Bash", "WebFetch", "WebSearch", "RunCode", "TerminalStart"]) {
      assert.ok(!offered.includes(tool), `${tool} must not be offered`);
    }
    assert.ok(!offered.some((name) => name.startsWith("mcp__")), "no MCP tool is offered");
    // permission.allowedTools from the user's configuration does not let the Write through.
    assert.equal(existsSync(target), false);
    assert.match(JSON.stringify(model.turnRequests[1]?.messages ?? []), /denied|not allowed|permission/iu);
    assert.equal(existsSync(mcpMarker), false, "the user's MCP server was not started");
    assert.equal(existsSync(hookMarker), false, "the user's hook did not run");

    // Without the switch the same configuration offers Bash and starts the MCP server (the
    // comparison the restricted run is about; the hook's run was seen before hooks were forced off).
    const baseline = await runCli(["exec", "--cwd", home.workspace, "hello"], { env: home.env, cwd: home.workspace });
    assert.equal(baseline.code, 0, baseline.stderr);
    assert.ok(offeredToolNames(model.turnRequests.at(-1)).includes("Bash"));
    assert.equal(existsSync(mcpMarker), true, "without --restricted the MCP server is started");
    assert.equal(existsSync(hookMarker), true, "without --restricted the hook runs");
  } finally {
    await model.close();
    await home.cleanup();
  }
});

test("built CLI: --restricted skips malformed user and project config before parsing", async () => {
  const model = await startFakeModel([{ text: "Restricted run." }, { text: "Ordinary run." }]);
  const home = await createIsolatedHome(model.port);
  try {
    const env = { ...home.env, ORVLET_LOG_CONSOLE: "1" };
    await writeFile(join(home.home, ".orvlet", "cli", "config.json"), "{ malformed user config");
    await mkdir(join(home.workspace, ".orvlet"), { recursive: true });
    await writeFile(join(home.workspace, ".orvlet", "config.json"), "{ malformed project config");
    await mkdir(join(home.home, ".agents"), { recursive: true });
    await mkdir(join(home.workspace, ".agents"), { recursive: true });
    await writeFile(join(home.home, ".agents", "mcp.json"), "{ malformed user MCP config");
    await writeFile(join(home.workspace, ".agents", "mcp.json"), "{ malformed project MCP config");

    const restricted = await runCli(
      ["exec", "--restricted", "--cwd", home.workspace, "hello"],
      { env, cwd: home.workspace },
    );
    assert.equal(restricted.code, 0, restricted.stderr);
    assert.doesNotMatch(restricted.stderr, /event=config\.file\.invalid/u);

    const ordinary = await runCli(
      ["exec", "--cwd", home.workspace, "hello"],
      { env, cwd: home.workspace },
    );
    assert.equal(ordinary.code, 0, ordinary.stderr);
    assert.ok(
      ordinary.stderr.split("\n").filter((line) => line.includes("event=config.file.invalid")).length >= 2,
      "the ordinary run parsed and reported both user and project config files",
    );
  } finally {
    await model.close();
    await home.cleanup();
  }
});

test("built CLI: --restricted refuses Full access before any model request, and outside headless runs", async () => {
  const model = await startFakeModel([]);
  const home = await createIsolatedHome(model.port);
  try {
    const yolo = await runCli(["-p", "hi", "--restricted", "--mode", "yolo", "--cwd", home.workspace], {
      env: home.env,
      cwd: home.workspace,
    });
    assert.equal(yolo.code, 1);
    assert.match(yolo.stderr, /--restricted cannot be combined with Full access \(--mode yolo\)\./u);
    const tui = await runCli(["tui", "--restricted"], { env: home.env, cwd: home.workspace });
    assert.equal(tui.code, 1);
    assert.match(tui.stderr, /--restricted can only be used with exec, --prompt, --target or eval\./u);
    assert.equal(model.turnRequests.length, 0);
  } finally {
    await model.close();
    await home.cleanup();
  }
});

test("built CLI: eval --restricted runs each case restricted (no Bash offered to the case's agent)", async () => {
  const model = await startFakeModel([{ text: "Nothing to change." }]);
  const home = await createIsolatedHome(model.port);
  try {
    const gitEnv = {
      ...home.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], {
        cwd: home.workspace,
        env: gitEnv,
      });
    await writeFile(join(home.workspace, "README.md"), "hello\n");
    await mkdir(join(home.workspace, "evals"), { recursive: true });
    await writeFile(
      join(home.workspace, "evals", "case.yaml"),
      "name: restricted-case\nprompt: Look at the project.\nmode: edit\nassertions:\n  - type: fileUnchanged\n    path: README.md\n",
    );
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "fixture");
    const result = await runCli(
      ["eval", "--restricted", "--json", "--model", "fixture/fixture-model", "--cwd", home.workspace],
      { env: home.env, cwd: home.workspace, timeoutMs: 120_000 },
    );
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const lines = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; result?: { status: string } });
    assert.equal(lines.find((line) => line.type === "result")?.result?.status, "passed");
    const offered = offeredToolNames(model.turnRequests[0]);
    assert.ok(offered.length > 0);
    assert.ok(!offered.includes("Bash"), "the case's agent ran restricted");
    assert.ok(!offered.includes("WebFetch"));
  } finally {
    await model.close();
    await home.cleanup();
  }
});
