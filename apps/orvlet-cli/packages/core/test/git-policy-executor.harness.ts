// Shared harness for the git policy tests (specs/git-agent-policy.md): the real tool executor and permission
// service with an execution port that records the commands and environments it is asked to run.
import type { ExecutionPort, ExecutionRequest, PermissionBrokerRequest, SessionId } from "@orvlet/contracts";
import type { CommandSandboxState } from "@orvlet/shared/command-sandbox";
import type { GitAgentPolicy } from "@orvlet/shared/git-agent-policy";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

function sandboxState(): CommandSandboxState {
  return {
    policy: { mode: "full-access", network: "on", autoApprove: false } as CommandSandboxState["policy"],
    source: "project",
    enforcement: "seatbelt",
    enforced: false,
  };
}

export function gitPolicyExecutor(gitAgentPolicy: GitAgentPolicy | undefined) {
  const registry = createToolRegistry();
  registry.register(bashToolEntry);
  const commands: string[] = [];
  const envs: Array<ExecutionRequest["env"]> = [];
  const requests: PermissionBrokerRequest[] = [];
  const executionPort: ExecutionPort = {
    async run(request: ExecutionRequest) {
      // Orvlet's own hardened git calls (change discovery) use argv mode; only the agent's shell command counts here.
      if (request.command.mode === "shell" && request.command.command) {
        commands.push(request.command.command);
        envs.push(request.env);
      }
      const now = new Date();
      return {
        status: "completed",
        exitCode: 0,
        stdout: { text: "", bytes: 0, truncated: false },
        stderr: { text: "", bytes: 0, truncated: false },
        durationMs: 1,
        timedOut: false,
        cancelled: false,
        startedAt: now,
        completedAt: now,
      };
    },
    resolveCommandSandbox: async () => sandboxState(),
  };
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return { decision: "allow", reason: "Approved once" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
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
    ...(gitAgentPolicy ? { gitAgentPolicy } : {}),
  } as never);
  let counter = 0;
  return {
    commands,
    envs,
    requests,
    run: (command: string) => instance.execute({ id: `call_${counter++}`, name: "Bash", input: { command } }),
  };
}

