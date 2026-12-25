// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {
  CoreErrorType,
  type ExecutionPort,
  type ExecutionRequest,
  type PermissionBrokerRequest,
  type SessionId,
} from "@orvlet/contracts";
import type { CommandSandboxState } from "@orvlet/shared/command-sandbox";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import {
  UNATTENDED_CAPABILITY_LOCK_RULE_ID,
  evaluateUnattendedShellGuard,
  resolveToolTurnOrigin,
} from "../src/tool/executor/unattended-capability-guard.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

function createTestExecutor(
  unattended: boolean,
  extra?: { runtimeScope?: "main" | "subagent" },
) {
  const registry = createToolRegistry();
  registry.register(bashToolEntry);
  const commands: string[] = [];
  const brokerRequests: PermissionBrokerRequest[] = [];
  const emittedEvents: unknown[] = [];
  const sandboxState: CommandSandboxState = {
    policy: { mode: "full-access", network: "on", autoApprove: true } as CommandSandboxState["policy"],
    source: "project",
    enforcement: "seatbelt",
    enforced: false,
  };
  const executionPort: ExecutionPort = {
    async run(request: ExecutionRequest) {
      if (request.command.mode === "shell" && request.command.command) {
        commands.push(request.command.command);
      }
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
    permissionBroker: {
      unattended,
      requestPermission: async (request) => {
        brokerRequests.push(request);
        return { decision: "allow", reason: "Approved in test" };
      },
    },
    emitEvent: async (event: unknown) => {
      emittedEvents.push(event);
    },
    sessionId: "unattended-guard-session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    executionPort,
    workingDirectory: process.cwd(),
    workspaceRoot: process.cwd(),
    externalDirectoryExemptions: { readWrite: [], readOnly: [] },
    mode: "build",
    ...(extra?.runtimeScope ? { runtimeScope: extra.runtimeScope } : {}),
  } as never);
  let seq = 0;
  return {
    commands,
    brokerRequests,
    emittedEvents,
    run: (
      command: string,
      options?: { automationTurn?: boolean; turnOrigin?: "human-interactive" | "routine-cron" | "remote-bridge" | "subagent" },
    ) => executor.execute({ id: `u_${seq++}`, name: "Bash", input: { command } }, options),
  };
}

test("evaluateUnattendedShellGuard blocks shipping commands across Bash, TerminalStart, and TerminalWrite", () => {
  const blockedCases: Array<{ toolName: string; toolInput: unknown }> = [
    { toolName: "Bash", toolInput: { command: "git push origin main" } },
    { toolName: "Bash", toolInput: { command: "git -C /tmp/repo merge feature/x" } },
    { toolName: "TerminalStart", toolInput: { command: "gh pr merge 42 --squash" } },
    { toolName: "TerminalWrite", toolInput: { input: "gh release create v1.0.0\n" } },
  ];
  for (const item of blockedCases) {
    const decision = evaluateUnattendedShellGuard({ ...item, unattended: true });
    assert.equal(decision?.kind, "refuse", `expected refuse for ${item.toolName}`);
    assert.match(decision?.reason ?? "", /Unattended turn/i);
  }

  assert.equal(
    evaluateUnattendedShellGuard({
      toolName: "Bash",
      toolInput: { command: "git status --short" },
      unattended: true,
    }),
    undefined,
  );
  assert.equal(
    evaluateUnattendedShellGuard({
      toolName: "Bash",
      toolInput: { command: "git push origin feature/x" },
      unattended: false,
    }),
    undefined,
  );
});

test("ToolExecutorImpl structurally refuses git push and gh pr merge in unattended runs before execution", async () => {
  const unattendedExec = createTestExecutor(true);

  const pushResult = await unattendedExec.run("git push origin main");
  assert.equal(pushResult.success, false);
  assert.equal(pushResult.error?.type, CoreErrorType.PermissionDenied);
  assert.match(pushResult.error?.message ?? "", /Unattended turn/i);
  assert.equal(UNATTENDED_CAPABILITY_LOCK_RULE_ID, "unattended_turn.capability_lock");
  assert.ok(unattendedExec.emittedEvents.length >= 1, "expected permission denied event");
  assert.deepEqual(unattendedExec.commands, []);
  assert.deepEqual(unattendedExec.brokerRequests, []);

  const mergeResult = await unattendedExec.run("gh pr merge 101");
  assert.equal(mergeResult.success, false);
  assert.deepEqual(unattendedExec.commands, []);

  const statusResult = await unattendedExec.run("git status --short");
  assert.equal(statusResult.success, true);
  assert.deepEqual(unattendedExec.commands, ["git status --short"]);
});

test("ToolExecutorImpl allows interactive human turns to proceed through normal approval for git push", async () => {
  const interactiveExec = createTestExecutor(false);
  const pushResult = await interactiveExec.run("git push origin feature/work");
  assert.equal(pushResult.success, true);
  assert.deepEqual(interactiveExec.commands, ["git push origin feature/work"]);
});

test("row 3453: interactive broker still structurally blocks shipping commands in routine-cron, remote-bridge, and subagent turns", async () => {
  assert.equal(resolveToolTurnOrigin({ automationTurn: true }), "routine-cron");
  assert.equal(resolveToolTurnOrigin({ runtimeScope: "subagent" }), "subagent");
  assert.equal(resolveToolTurnOrigin({ turnOrigin: "remote-bridge" }), "remote-bridge");
  assert.equal(resolveToolTurnOrigin({ brokerUnattended: true }), "routine-cron");
  assert.equal(resolveToolTurnOrigin({}), "human-interactive");

  // Interactive broker (`unattended: false`) running a scheduled automation turn.
  const cronOnInteractive = createTestExecutor(false);
  const cronPush = await cronOnInteractive.run("git push origin main", { automationTurn: true });
  assert.equal(cronPush.success, false);
  assert.equal(cronPush.error?.type, CoreErrorType.PermissionDenied);
  assert.match(cronPush.error?.message ?? "", /routine-cron/i);
  assert.deepEqual(cronOnInteractive.commands, []);

  // Interactive broker running a relayed remote-bridge turn.
  const bridgePush = await cronOnInteractive.run("git merge feature/x", { turnOrigin: "remote-bridge" });
  assert.equal(bridgePush.success, false);
  assert.equal(bridgePush.error?.type, CoreErrorType.PermissionDenied);
  assert.match(bridgePush.error?.message ?? "", /remote-bridge/i);
  assert.deepEqual(cronOnInteractive.commands, []);

  // Subagent runtime scope with an interactive broker.
  const subagentExec = createTestExecutor(false, { runtimeScope: "subagent" });
  const subagentTag = await subagentExec.run("git tag v1.0.0");
  assert.equal(subagentTag.success, false);
  assert.equal(subagentTag.error?.type, CoreErrorType.PermissionDenied);
  assert.match(subagentTag.error?.message ?? "", /subagent/i);
  assert.deepEqual(subagentExec.commands, []);

  // Read-only git commands still succeed in subagent turns.
  const subagentStatus = await subagentExec.run("git status --short");
  assert.equal(subagentStatus.success, true);
  assert.deepEqual(subagentExec.commands, ["git status --short"]);
});
