// SPDX-License-Identifier: Apache-2.0
// Row 3453, "No Full access in an unattended turn" (specs/dec-2026-audit-council-upgrades.md): through the
// real ToolExecutorImpl, a task in Full access (yolo or turbo) runs an ordinary command without asking in an
// interactive turn, but every unattended origin evaluates the same call in Ask before changes: the approval
// client is asked (with mode "build"), and where nobody can answer the call is refused and never runs.
import assert from "node:assert/strict";
import test from "node:test";
import { type ExecutionPort, type PermissionBrokerRequest, type SessionId } from "@orvlet/contracts";
import { resolveUnattendedPermissionMode, unattendedFullAccessNotice } from "@orvlet/shared/dec2026-audit-hardening";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

type Origin = "human-interactive" | "routine-cron" | "remote-bridge" | "subagent";
const UNATTENDED: readonly Origin[] = ["routine-cron", "remote-bridge", "subagent"];
const COMMAND = "touch ./made-by-the-agent.txt";

function createExecutor(mode: "yolo" | "turbo", answer: "allow" | "nobody") {
  const registry = createToolRegistry();
  registry.register(bashToolEntry);
  const commands: string[] = [];
  const brokerRequests: PermissionBrokerRequest[] = [];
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
  };
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      unattended: answer === "nobody",
      requestPermission: async (request) => {
        brokerRequests.push(request);
        return answer === "allow"
          ? { decision: "allow", reason: "Approved in test" }
          : { decision: "deny", reason: "No permission client configured" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: "full-access-attenuation" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    sessionModePort: { getMode: () => mode, getPrePlanMode: () => undefined, isPlanEnabled: () => false },
    fileSystemPort: new NodeFileSystemAdapter(),
    executionPort,
    workingDirectory: process.cwd(),
    workspaceRoot: process.cwd(),
    externalDirectoryExemptions: { readWrite: [], readOnly: [] },
    mode,
  } as never);
  let seq = 0;
  const options = (origin: Origin) => (origin === "routine-cron" ? { automationTurn: true } : origin === "human-interactive" ? {} : { turnOrigin: origin });
  return {
    commands,
    brokerRequests,
    bash: (origin: Origin) => executor.execute({ id: `b_${seq++}`, name: "Bash", input: { command: COMMAND } }, options(origin)),
  };
}

for (const mode of ["yolo", "turbo"] as const) {
  test(`row 3453: an interactive turn in ${mode} runs the command without asking`, async () => {
    const exec = createExecutor(mode, "allow");
    const result = await exec.bash("human-interactive");
    assert.equal(result.success, true, result.error?.message);
    assert.deepEqual(exec.commands, [COMMAND]);
    assert.deepEqual(exec.brokerRequests, [], "Full access did not ask");
  });

  test(`row 3453: every unattended origin in ${mode} asks first (mode build) and runs only after the approval`, async () => {
    for (const origin of UNATTENDED) {
      const exec = createExecutor(mode, "allow");
      const result = await exec.bash(origin);
      assert.equal(result.success, true, `${origin}: ${result.error?.message}`);
      assert.equal(exec.brokerRequests.length, 1, `${origin}: the approval client was asked`);
      assert.equal(exec.brokerRequests[0]?.mode, "build", `${origin}: the request is evaluated in Ask before changes`);
      assert.deepEqual(exec.commands, [COMMAND]);
    }
  });

  test(`row 3453: every unattended origin in ${mode} with nobody to answer is refused and never runs`, async () => {
    for (const origin of UNATTENDED) {
      const exec = createExecutor(mode, "nobody");
      const result = await exec.bash(origin);
      assert.equal(result.success, false, origin);
      assert.deepEqual(exec.commands, [], `${origin}: nothing reached the execution port`);
    }
  });
}

test("row 3453: resolveUnattendedPermissionMode only changes Full access in unattended turns", () => {
  assert.deepEqual(resolveUnattendedPermissionMode("routine-cron", "yolo"), { mode: "build", attenuated: true });
  assert.deepEqual(resolveUnattendedPermissionMode("subagent", "turbo"), { mode: "build", attenuated: true });
  assert.deepEqual(resolveUnattendedPermissionMode("remote-bridge", "edit"), { mode: "edit", attenuated: false });
  assert.deepEqual(resolveUnattendedPermissionMode("human-interactive", "yolo"), { mode: "yolo", attenuated: false });
  assert.deepEqual(resolveUnattendedPermissionMode(undefined, "yolo"), { mode: "yolo", attenuated: false });
  assert.equal(
    unattendedFullAccessNotice("routine-cron"),
    "Full access does not run unattended. This scheduled run used Ask before changes; the saved mode is unchanged.",
  );
});
