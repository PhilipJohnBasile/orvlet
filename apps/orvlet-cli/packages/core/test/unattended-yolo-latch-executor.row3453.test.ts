// SPDX-License-Identifier: Apache-2.0
// Row 3453: the unattended capability lock seen through the real ToolExecutorImpl. Tag pushes,
// release creation and switching a task to Full access are refused for every unattended origin,
// even when the executor runs in Full access with sandbox auto-approve on.
import assert from "node:assert/strict";
import test from "node:test";
import {
  CoreErrorType,
  type AppControlPort,
  type ExecutionPort,
  type PermissionBrokerRequest,
  type SessionId,
} from "@orvlet/contracts";
import { APP_CONTROL_TOOL_NAMES } from "@orvlet/shared";
import type { CommandSandboxState } from "@orvlet/shared/command-sandbox";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { createDenyPermissionBroker } from "../src/permission/broker.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { evaluateUnattendedFullAccessSwitchGuard } from "../src/tool/executor/unattended-capability-guard.ts";
import { createAppControlWorkerEntries } from "../src/tool/handlers/app-control-worker-entries.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

type Origin = "human-interactive" | "routine-cron" | "remote-bridge" | "subagent";
const UNATTENDED: readonly Origin[] = ["routine-cron", "remote-bridge", "subagent"];

function createExecutor(mode: "build" | "yolo", headless?: { fullAccessChosen: boolean }) {
  const registry = createToolRegistry();
  registry.register(bashToolEntry);
  for (const entry of createAppControlWorkerEntries()) registry.register(entry);
  const commands: string[] = [];
  const brokerRequests: PermissionBrokerRequest[] = [];
  const portRequests: Parameters<AppControlPort["execute"]>[0][] = [];
  const sandboxState: CommandSandboxState = {
    policy: { mode: "full-access", network: "on", autoApprove: true } as CommandSandboxState["policy"],
    source: "project",
    enforcement: "seatbelt",
    enforced: false,
  };
  const executionPort: ExecutionPort = {
    async run(request) {
      if (request.command.mode === "shell" && request.command.command) commands.push(request.command.command);
      const now = new Date();
      return {
        status: "completed",
        exitCode: 0,
        stdout: { text: "ok", bytes: 2, truncated: false },
        stderr: { text: "", bytes: 0, truncated: false },
        durationMs: 1,
        timedOut: false,
        cancelled: false,
        startedAt: now,
        completedAt: now,
      };
    },
    resolveCommandSandbox: async () => sandboxState,
  };
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: headless ? createDenyPermissionBroker(headless) : {
      unattended: false,
      requestPermission: async (request) => {
        brokerRequests.push(request);
        return { decision: "allow", reason: "Approved in test" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: "yolo-latch-session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    sessionModePort: { getMode: () => mode, getPrePlanMode: () => undefined, isPlanEnabled: () => false },
    appControlPort: {
      execute: async (request: Parameters<AppControlPort["execute"]>[0]) => {
        portRequests.push(request);
        return { ok: true, message: "Task config changed." };
      },
    },
    fileSystemPort: new NodeFileSystemAdapter(),
    executionPort,
    workingDirectory: process.cwd(),
    workspaceRoot: process.cwd(),
    externalDirectoryExemptions: { readWrite: [], readOnly: [] },
    mode,
  } as never);
  let seq = 0;
  const options = (origin: Origin) => (origin === "routine-cron" ? { automationTurn: true } : { turnOrigin: origin });
  return {
    commands,
    brokerRequests,
    portRequests,
    bash: (command: string, origin: Origin) =>
      executor.execute({ id: `b_${seq++}`, name: "Bash", input: { command } }, options(origin)),
    setTaskMode: (taskMode: string, origin: Origin) =>
      executor.execute(
        { id: `m_${seq++}`, name: APP_CONTROL_TOOL_NAMES.setTaskConfig, input: { task_id: "task-other", mode: taskMode } },
        options(origin),
      ),
  };
}

const SHIPPING_COMMANDS = [
  "git push origin main",
  "git tag v1.0.0 && git push origin v1.0.0",
  "git push --tags",
  "git -C ./repo tag -a v2.0.0 -m release",
  "gh release create v1.0.0 --notes ship",
];

for (const mode of ["build", "yolo"] as const) {
  test(`row 3453: ToolExecutorImpl (${mode} mode, full-access auto-approve) refuses push, tag push and gh release in every unattended origin`, async () => {
    for (const origin of UNATTENDED) {
      const exec = createExecutor(mode);
      for (const command of SHIPPING_COMMANDS) {
        const result = await exec.bash(command, origin);
        assert.equal(result.success, false, `${origin} ${command}`);
        assert.equal(result.error?.type, CoreErrorType.PermissionDenied);
        assert.match(result.error?.message ?? "", new RegExp(`Unattended turn \\(${origin}\\)`, "u"));
      }
      assert.deepEqual(exec.commands, [], `${origin}: nothing reached the execution port`);
      assert.deepEqual(exec.brokerRequests, [], `${origin}: no approval prompt was raised`);
    }
  });
}

test("row 3453: ToolExecutorImpl refuses app_set_task_config to yolo or turbo in every unattended origin before approval or the app port", async () => {
  for (const origin of UNATTENDED) {
    const exec = createExecutor("yolo");
    for (const taskMode of ["yolo", "turbo"]) {
      const result = await exec.setTaskMode(taskMode, origin);
      assert.equal(result.success, false, `${origin} ${taskMode}`);
      assert.equal(result.error?.type, CoreErrorType.PermissionDenied);
      assert.match(result.error?.message ?? "", new RegExp(`Unattended turn \\(${origin}\\) cannot switch on Full access \\(${taskMode}\\)`, "u"));
    }
    assert.deepEqual(exec.portRequests, []);
    assert.deepEqual(exec.brokerRequests, []);
  }
});

test("row 3453: lowering another task's mode from an unattended turn and Full access from an interactive turn still reach approval", async () => {
  const cron = createExecutor("yolo");
  const lowered = await cron.setTaskMode("build", "routine-cron");
  assert.equal(lowered.success, true, lowered.error?.message);
  assert.equal(cron.portRequests.length, 1);

  const interactive = createExecutor("yolo");
  const raised = await interactive.setTaskMode("yolo", "human-interactive");
  assert.equal(raised.success, true, raised.error?.message);
  assert.equal(interactive.brokerRequests.length, 1, "the user approves the change");
  assert.equal(interactive.portRequests.length, 1);
});

test("row 3453: evaluateUnattendedFullAccessSwitchGuard ignores other tools and interactive turns", () => {
  const name = APP_CONTROL_TOOL_NAMES.setTaskConfig;
  assert.equal(evaluateUnattendedFullAccessSwitchGuard({ toolName: name, toolInput: { mode: "yolo" }, origin: "human-interactive" }), undefined);
  assert.equal(evaluateUnattendedFullAccessSwitchGuard({ toolName: "Bash", toolInput: { mode: "yolo" }, origin: "subagent" }), undefined);
  assert.equal(evaluateUnattendedFullAccessSwitchGuard({ toolName: name, toolInput: { mode: "plan" }, origin: "subagent" }), undefined);
  assert.equal(evaluateUnattendedFullAccessSwitchGuard({ toolName: name, toolInput: { mode: "turbo" }, origin: "remote-bridge" })?.kind, "refuse");
});

test("a headless run has Full access only when its command line chose it, and never ships or runs a schedule with it", async () => {
  const chosen = createExecutor("yolo", { fullAccessChosen: true });
  assert.equal((await chosen.bash("touch note.txt", "human-interactive")).success, true);
  assert.deepEqual(chosen.commands, ["touch note.txt"]);
  const push = await chosen.bash("git push origin main", "human-interactive");
  assert.equal(push.success, false);
  assert.match(push.error?.message ?? "", /Unattended turn/u);
  for (const origin of UNATTENDED) {
    assert.equal((await chosen.bash("touch other.txt", origin)).success, false, `${origin} stays in Ask before changes`);
  }
  assert.deepEqual(chosen.commands, ["touch note.txt"]);

  const inherited = createExecutor("yolo", { fullAccessChosen: false });
  assert.equal((await inherited.bash("touch note.txt", "human-interactive")).success, false);
  assert.deepEqual(inherited.commands, []);
});
