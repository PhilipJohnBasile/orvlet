// Shared harness for the rows 1784-1936 permission tests (copy of the approval-controls-v537 harness
// with the terminal tools, a settable session and an optional extra sandbox policy).
// Approval controls (specs/approval-controls.md; ledger rows 1738, 1739, 1746, 1747, 1813, 1821,
// 1835, 1890): the real tool executor and permission service with an execution port that returns
// the user's command sandbox policy, real files in a temporary project and a scripted broker.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CollaborationMode,
  ExecutionPort,
  McpPort,
  McpToolDescriptor,
  PermissionBrokerRequest,
  PermissionBrokerResult,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import type { CommandSandboxPolicy, CommandSandboxState } from "@orvlet/shared/command-sandbox";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { terminalWriteEntry } from "../src/tool/handlers/terminal-entries.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import { grepToolEntry } from "../src/tool/handlers/grep.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { applyPatchToolEntry } from "../src/tool/handlers/apply-patch.ts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";

export interface Layout {
  base: string;
  project: string;
  outside: string;
}

export async function withLayout(run: (layout: Layout) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-approval-controls-")));
  const project = join(base, "project");
  const outside = join(base, "outside");
  try {
    await mkdir(join(project, "config"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(project, "notes.txt"), "TOKEN in notes\n");
    await writeFile(join(project, "config", "prod.cfg"), "TOKEN=secret\n");
    await writeFile(join(project, "config", "keep.txt"), "TOKEN kept\n");
    await writeFile(join(outside, "other.txt"), "outside\n");
    await run({ base, project, outside });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

export function sandboxState(policy: Partial<CommandSandboxPolicy>): CommandSandboxState {
  return {
    policy: { mode: "full-access", network: "on", autoApprove: false, ...policy } as CommandSandboxPolicy,
    source: "project",
    enforcement: "seatbelt",
    enforced: false,
  };
}

const MCP_TOOLS: McpToolDescriptor[] = [
  {
    serverName: "notes",
    toolName: "list",
    description: "Lists notes.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    autoApproveReadOnly: true,
  },
  {
    serverName: "node_repl",
    toolName: "js",
    description: "Runs a Browser Use cell.",
    inputSchema: { type: "object", properties: { code: { type: "string" } } },
  },
  {
    serverName: "chat",
    toolName: "send_message",
    description: "Sends a chat message.",
    inputSchema: { type: "object", properties: { text: { type: "string" }, channel: { type: "string" } } },
  },
  {
    serverName: "notes",
    toolName: "save",
    description: "Saves a note.",
    inputSchema: { type: "object", properties: { title: { type: "string" } } },
  },
];

export function executor(
  layout: Layout,
  options: {
    mode?: CollaborationMode;
    policy?: Partial<CommandSandboxPolicy>;
    rules?: PermissionRuleset | null;
    answer?: (request: PermissionBrokerRequest) => PermissionBrokerResult;
    permissionService?: PermissionService;
    startedFromDispatch?: boolean;
    computerUsePort?: unknown;
    extraEntries?: Array<Parameters<ReturnType<typeof createToolRegistry>["register"]>[0]>;
  } = {},
) {
  const registry = createToolRegistry();
  for (const entry of [readToolEntry, editToolEntry, writeToolEntry, grepToolEntry, bashToolEntry, applyPatchToolEntry, terminalWriteEntry]) {
    registry.register(entry);
  }
  for (const entry of options.extraEntries ?? []) registry.register(entry);
  const mcpCalls: string[] = [];
  registerMcpTools(
    registry,
    {
      callTool: async (request: { serverName: string; toolName: string }) => {
        mcpCalls.push(`${request.serverName}/${request.toolName}`);
        return { content: [{ type: "text", text: "ok" }] };
      },
    } as unknown as McpPort,
    MCP_TOOLS,
  );
  const commands: string[] = [];
  const executionRequests: Array<Parameters<ExecutionPort["run"]>[0]> = [];
  const executionPort: ExecutionPort = {
    async run(request) {
      executionRequests.push(request);
      if (request.command.mode === "shell" && request.command.command) commands.push(request.command.command);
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
    resolveCommandSandbox: async () => sandboxState(options.policy ?? {}),
  };
  const requests: PermissionBrokerRequest[] = [];
  const events: Array<{ type: string; reason?: string }> = [];
  let rules: PermissionRuleset | null = options.rules ?? null;
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: options.permissionService ?? new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return options.answer?.(request) ?? { decision: "allow", reason: "Approved once" };
      },
    },
    emitEvent: async (event: { type: string; reason?: string }) => {
      events.push(event);
    },
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => rules,
      saveProjectPermission: async (input: { permission: PermissionRuleset }) => {
        rules = input.permission;
        return rules;
      },
    } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    executionPort,
    workingDirectory: layout.project,
    workspaceRoot: layout.project,
    externalDirectoryExemptions: { readWrite: [], readOnly: [] },
    mode: options.mode ?? "build",
    ...(options.startedFromDispatch ? { startedFromDispatch: true } : {}),
    ...(options.computerUsePort ? { computerUsePort: options.computerUsePort } : {}),
  } as never);
  let counter = 0;
  return {
    requests,
    events,
    commands,
    executionRequests,
    mcpCalls,
    projectRules: () => rules,
    run: (name: string, input: unknown) => instance.execute({ id: `call_${counter++}_${name}`, name, input }),
  };
}

export function errorText(result: unknown): string {
  return JSON.stringify(result);
}
