// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/approval-controls-v537.test.ts
// Approval controls (specs/approval-controls.md; ledger rows 1738, 1739, 1746, 1747, 1813, 1821,
// 1835, 1890): the real tool executor and permission service with an execution port that returns
// the user's command sandbox policy, real files in a temporary project and a scripted broker.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import { parameterRuleProblem } from "../src/permission/parameter-rules.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import { grepToolEntry } from "../src/tool/handlers/grep.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { applyPatchToolEntry } from "../src/tool/handlers/apply-patch.ts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { protectedConfigFileKind, permanentDeletionReason } from "../src/tool/executor/approval-controls.ts";

interface Layout {
  base: string;
  project: string;
  outside: string;
}

async function withLayout(run: (layout: Layout) => Promise<void>): Promise<void> {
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

function sandboxState(policy: Partial<CommandSandboxPolicy>): CommandSandboxState {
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
    serverName: "notes",
    toolName: "save",
    description: "Saves a note.",
    inputSchema: { type: "object", properties: { title: { type: "string" } } },
  },
];

function executor(
  layout: Layout,
  options: {
    mode?: CollaborationMode;
    policy?: Partial<CommandSandboxPolicy>;
    rules?: PermissionRuleset | null;
    answer?: (request: PermissionBrokerRequest) => PermissionBrokerResult;
  } = {},
) {
  const registry = createToolRegistry();
  for (const entry of [readToolEntry, editToolEntry, writeToolEntry, grepToolEntry, bashToolEntry, applyPatchToolEntry]) {
    registry.register(entry);
  }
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
  const executionPort: ExecutionPort = {
    async run(request) {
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
    permissionService: new PermissionService(),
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
  } as never);
  let counter = 0;
  return {
    requests,
    events,
    commands,
    mcpCalls,
    run: (name: string, input: unknown) => instance.execute({ id: `call_${counter++}_${name}`, name, input }),
  };
}

function errorText(result: unknown): string {
  return JSON.stringify(result);
}

// ---------------------------------------------------------------------------------------------
// Row 1739: deny-read rules

test("deny-read rules refuse file tools on exact paths and globs, whatever allows the call", async () => {
  await withLayout(async (layout) => {
    const run = executor(layout, {
      mode: "yolo",
      policy: { denyRead: ["**/*.cfg", join(layout.outside, "other.txt")] },
      rules: { version: 1, allow: [{ toolName: "Read" }] },
    });
    const glob = await run.run("Read", { file_path: "config/prod.cfg" });
    assert.equal(glob.success, false);
    assert.match(errorText(glob), /blocked by your deny-read rule \*\*\/\*\.cfg/u);
    const exact = await run.run("Read", { file_path: join(layout.outside, "other.txt") });
    assert.equal(exact.success, false);
    assert.match(errorText(exact), /deny-read rule/u);
    // Other files read as before, without a prompt in Full access.
    assert.equal((await run.run("Read", { file_path: "notes.txt" })).success, true);
    assert.equal(run.requests.length, 0);
    // A folder search leaves the denied file out.
    const grep = await run.run("Grep", { pattern: "TOKEN", path: "config", output_mode: "files_with_matches" });
    assert.equal(grep.success, true);
    const text = errorText(grep);
    assert.match(text, /keep\.txt/u);
    assert.doesNotMatch(text, /prod\.cfg/u);
  });
});

// ---------------------------------------------------------------------------------------------
// Row 1813: reads outside the project ask, always ask or are blocked

test("reads outside the project: ask, always ask in Full access, or blocked in every mode", async () => {
  await withLayout(async (layout) => {
    const file = join(layout.outside, "other.txt");
    const ask = executor(layout, { answer: () => ({ decision: "deny", reason: "no" }) });
    assert.equal((await ask.run("Read", { file_path: file })).success, false);
    assert.equal(ask.requests[0]?.optionsPolicy, "external-directory");

    const fullDefault = executor(layout, { mode: "yolo" });
    assert.equal((await fullDefault.run("Read", { file_path: file })).success, true);
    assert.equal(fullDefault.requests.length, 0);

    const always = executor(layout, { mode: "yolo", policy: { outsideReads: "always-ask" } });
    assert.equal((await always.run("Read", { file_path: file })).success, true);
    assert.equal(always.requests.length, 1);
    assert.equal(always.requests[0]?.optionsPolicy, "external-directory");

    for (const mode of ["build", "edit", "yolo", "turbo"] as const) {
      const blocked = executor(layout, { mode, policy: { outsideReads: "block" } });
      const result = await blocked.run("Read", { file_path: file });
      assert.equal(result.success, false, mode);
      assert.match(errorText(result), /outside this project is blocked/u, mode);
      assert.equal(blocked.requests.length, 0, mode);
    }
    // The reviewer (auto mode) never answers the outside ask.
    const limit = classifyApprovalReviewerHardLimit({ toolName: "Read", input: { file_path: file }, riskLevel: "low", optionsPolicy: "external-directory" });
    assert.equal(limit.limited, true);
  });
});

// ---------------------------------------------------------------------------------------------
// Row 2474: file changes outside the project are blocked in every mode

test("writes outside the project: ask by default, blocked in every mode with outsideWrites block; reads and inside writes unaffected", async () => {
  await withLayout(async (layout) => {
    const outsideFile = join(layout.outside, "new.txt");
    const ask = executor(layout, { mode: "edit", answer: () => ({ decision: "deny", reason: "no" }) });
    assert.equal((await ask.run("Write", { file_path: outsideFile, content: "x\n" })).success, false);
    assert.equal(ask.requests.length, 1, "default policy still asks");

    for (const mode of ["build", "edit", "yolo", "turbo"] as const) {
      const blocked = executor(layout, { mode, policy: { outsideWrites: "block" } });
      const write = await blocked.run("Write", { file_path: outsideFile, content: "x\n" });
      assert.equal(write.success, false, mode);
      assert.match(errorText(write), /Changing files outside this project is blocked by the user's settings/u, mode);
      assert.equal(blocked.requests.length, 0, mode);
      const edit = await blocked.run("Edit", { file_path: join(layout.outside, "other.txt"), old_string: "a", new_string: "b" });
      assert.equal(edit.success, false, mode);
      assert.match(errorText(edit), /outside this project is blocked/u, mode);
      // Reads keep their own rule: with outsideReads at its default a Full-access read still succeeds.
      if (mode === "yolo") assert.equal((await blocked.run("Read", { file_path: join(layout.outside, "other.txt") })).success, true);
      // Inside the project nothing changes.
      assert.equal((await blocked.run("Write", { file_path: `inside-${mode}.txt`, content: "ok\n" })).success, true, mode);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Row 1746: protected files that can make commands run

test("protected command-running files ask in Edit automatically and with an allow rule, naming why", async () => {
  await withLayout(async (layout) => {
    assert.equal(protectedConfigFileKind("/home/u/.zshrc"), "shell startup file");
    assert.equal(protectedConfigFileKind("/repo/.git/config"), "Git configuration file");
    assert.equal(protectedConfigFileKind("/repo/.husky/pre-commit"), "Git hook configuration");
    assert.equal(protectedConfigFileKind("/repo/.npmrc"), "package manager configuration");
    assert.equal(protectedConfigFileKind("/repo/.pre-commit-config.yaml"), "Git hook configuration");
    assert.equal(protectedConfigFileKind("/repo/.envrc"), "build tool configuration");
    assert.equal(protectedConfigFileKind("/repo/src/index.ts"), undefined);

    const edit = executor(layout, { mode: "edit", answer: () => ({ decision: "deny", reason: "no" }) });
    assert.equal((await edit.run("Write", { file_path: "notes.md", content: "ok\n" })).success, true);
    assert.equal(edit.requests.length, 0, "ordinary files are still edited automatically");
    const npmrc = await edit.run("Write", { file_path: ".npmrc", content: "registry=https://example.invalid\n" });
    assert.equal(npmrc.success, false);
    assert.equal(edit.requests.length, 1);
    assert.match(edit.requests[0]!.reason, /\.npmrc is a package manager configuration/u);
    assert.equal(edit.requests[0]!.optionsPolicy, "no-always-allow");
    const reviewer = classifyApprovalReviewerHardLimit({
      toolName: "Write",
      input: { file_path: ".npmrc" },
      riskLevel: "medium",
      optionsPolicy: "no-always-allow",
    });
    assert.equal(reviewer.limited, true, "the approval reviewer never answers it");

    const ruled = executor(layout, { rules: { version: 1, allow: [{ toolName: "Edit" }] }, answer: () => ({ decision: "allow" }) });
    assert.equal((await ruled.run("Write", { file_path: ".husky/pre-commit", content: "echo hi\n" })).success, true);
    assert.equal(ruled.requests.length, 1, "an allow rule does not skip it");
    assert.match(ruled.requests[0]!.reason, /Git hook configuration/u);

    const full = executor(layout, { mode: "yolo" });
    assert.equal((await full.run("Write", { file_path: ".envrc", content: "export A=1\n" })).success, true);
    assert.equal(full.requests.length, 0, "Full access keeps its meaning");
  });
});

// ---------------------------------------------------------------------------------------------
// Row 1890: permanent deletions ask in every mode

test("permanent deletions ask in Edit, Full access and with an allow rule unless the mode decides", async () => {
  await withLayout(async (layout) => {
    assert.match(permanentDeletionReason("Bash", { command: "rm -rf build" }) ?? "", /runs rm/u);
    assert.match(permanentDeletionReason("Bash", { command: "cd x && sudo -u me find . -name '*.o' -delete" }) ?? "", /find -delete/u);
    assert.match(permanentDeletionReason("Bash", { command: "echo $(git clean -fdx)" }) ?? "", /git clean/u);
    assert.equal(permanentDeletionReason("Bash", { command: "ls -la && git status" }), undefined);
    assert.equal(permanentDeletionReason("Bash", { command: "git rm --cached a" }), undefined);
    assert.match(
      permanentDeletionReason("ApplyPatch", { patch_text: "*** Begin Patch\n*** Delete File: notes.txt\n*** End Patch" }) ?? "",
      /deletes notes\.txt/u,
    );

    for (const mode of ["edit", "yolo"] as const) {
      const run = executor(layout, { mode, rules: { version: 1, allow: [{ toolName: "Bash", ruleContent: "rm:*" }] }, answer: () => ({ decision: "deny", reason: "no" }) });
      const result = await run.run("Bash", { command: "rm notes.txt" });
      assert.equal(result.success, false, `${mode}: ${JSON.stringify(run.requests)}`);
      assert.equal(run.requests.length, 1, mode);
      assert.match(run.requests[0]!.reason, /Permanent deletion/u, mode);
      assert.equal(run.requests[0]!.optionsPolicy, "no-always-allow", mode);
      assert.deepEqual(run.commands, [], `${mode}: nothing ran`);
      // A command that deletes nothing runs without the deletion prompt in Full access.
      if (mode === "yolo") {
        await run.run("Bash", { command: "echo hi" });
        assert.deepEqual(run.commands, ["echo hi"], "it ran");
        assert.equal(run.requests.length, 1);
      }
    }
    const modeDecides = executor(layout, { mode: "yolo", policy: { deletions: "mode" } });
    await modeDecides.run("Bash", { command: "rm notes.txt" });
    assert.deepEqual(modeDecides.commands, ["rm notes.txt"]);
    assert.equal(modeDecides.requests.length, 0);
    const turbo = executor(layout, { mode: "turbo" });
    await turbo.run("Bash", { command: "rm notes.txt" });
    assert.deepEqual(turbo.commands, ["rm notes.txt"]);
    assert.equal(turbo.requests.length, 0, "Turbo bypasses every prompt");
  });
});

// ---------------------------------------------------------------------------------------------
// Row 1821: prompt kinds declined automatically

test("chosen prompt kinds are declined automatically with a reason; other prompts still ask", async () => {
  await withLayout(async (layout) => {
    const run = executor(layout, { policy: { autoReject: ["outside-write", "mcp", "rule-ask"] }, rules: { version: 1, ask: [{ toolName: "Grep" }] } });
    const outside = await run.run("Write", { file_path: join(layout.outside, "new.txt"), content: "x\n" });
    assert.equal(outside.success, false);
    assert.match(errorText(outside), /Declined automatically: the user's approval settings decline prompts for changing files outside the project/u);
    const mcp = await run.run("mcp__notes__save", { title: "x" });
    assert.equal(mcp.success, false);
    assert.match(errorText(mcp), /prompts for MCP tool calls/u);
    assert.deepEqual(run.mcpCalls, []);
    const ruleAsk = await run.run("Grep", { pattern: "TOKEN", path: "." });
    assert.equal(ruleAsk.success, false);
    assert.match(errorText(ruleAsk), /calls your Ask rules ask about/u);
    assert.equal(run.requests.length, 0, "nothing was asked");
    assert.ok(run.events.some((event) => event.type === "permission_denied" || event.type.includes("denied")), "the denial is visible in the timeline");
    // A kind that is not chosen still asks: reading outside the project.
    assert.equal((await run.run("Read", { file_path: join(layout.outside, "other.txt") })).success, true);
    assert.equal(run.requests.length, 1);
    assert.equal(run.requests[0]!.optionsPolicy, "external-directory");
  });
});

// ---------------------------------------------------------------------------------------------
// Row 1738: rules on input fields

test("Tool(field:value) rules match input fields; Bash prefixes and WebFetch domains keep their meaning", () => {
  const service = new PermissionService();
  const rules: PermissionRuleset = {
    version: 1,
    deny: [{ toolName: "Agent", ruleContent: "subagent_type:general*", reason: "no general-purpose subagents" }],
    ask: [{ toolName: "Read", ruleContent: "limit:5" }],
    allow: [{ toolName: "Bash", ruleContent: "npm:*" }],
  };
  const check = (toolName: string, input: unknown, mode: CollaborationMode = "build") =>
    service.checkPermission({ toolName, input, riskLevel: "medium", mode, workingDirectory: "/repo" }, undefined, rules);
  const opus = check("Agent", { description: "x", prompt: "y", subagent_type: "general-purpose" });
  assert.equal(opus.decision, "deny");
  assert.equal(opus.reason, "Denied by your rule: no general-purpose subagents");
  assert.notEqual(check("Agent", { description: "x", prompt: "y", subagent_type: "explore" }).ruleId, "rule.project.deny");
  assert.notEqual(check("Agent", { description: "x", prompt: "y" }).ruleId, "rule.project.deny");
  assert.equal(check("Read", { file_path: "/repo/a", limit: 5 }).ruleId, "rule.project.ask");
  assert.notEqual(check("Read", { file_path: "/repo/a", limit: 6 }).ruleId, "rule.project.ask");
  // `npm` is not a Bash input field, so the rule stays a command prefix.
  assert.equal(check("Bash", { command: "npm test" }).ruleId, "rule.project.allow");

  const fields = (tool: string) => (tool === "Agent" ? ["description", "prompt", "subagent_type"] : undefined);
  assert.match(parameterRuleProblem("Agent", "subagent:general", fields) ?? "", /Agent has no input field “subagent”/u);
  assert.equal(parameterRuleProblem("Agent", "subagent_type:general*", fields), undefined);
  assert.equal(parameterRuleProblem("Bash", "npm:*", fields), undefined);
  assert.equal(parameterRuleProblem("mcp__x__y", "anything:1", fields), undefined);
});

// ---------------------------------------------------------------------------------------------
// Row 1835: rule justifications

test("an Ask rule's justification is shown in the prompt and reaches the model on Deny", async () => {
  await withLayout(async (layout) => {
    const run = executor(layout, {
      rules: { version: 1, ask: [{ toolName: "Grep", reason: "searches can be slow on this repository" }] },
      answer: () => ({ decision: "deny", reason: "The user denied this tool call." }),
    });
    const result = await run.run("Grep", { pattern: "TOKEN", path: "." });
    assert.equal(result.success, false);
    assert.equal(run.requests[0]!.reason, "Your rule asks first: searches can be slow on this repository");
    assert.match(errorText(result), /Your rule asks first: searches can be slow on this repository/u);
    const denied = executor(layout, { rules: { version: 1, deny: [{ toolName: "Grep", reason: "use the index" }] } });
    assert.match(errorText(await denied.run("Grep", { pattern: "x", path: "." })), /Denied by your rule: use the index/u);
  });
});

// ---------------------------------------------------------------------------------------------
// Row 1747: read-only MCP tools without asking

test("a server's declared read-only tools run without asking; its other tools still ask", async () => {
  await withLayout(async (layout) => {
    const run = executor(layout, { answer: () => ({ decision: "deny", reason: "no" }) });
    assert.equal((await run.run("mcp__notes__list", {})).success, true);
    assert.equal(run.requests.length, 0);
    assert.deepEqual(run.mcpCalls, ["notes/list"]);
    assert.equal((await run.run("mcp__notes__save", { title: "x" })).success, false);
    assert.equal(run.requests.length, 1, "the write asks");
    // A project deny rule still wins, and plan mode keeps its own rules.
    const denied = executor(layout, { rules: { version: 1, deny: [{ toolName: "mcp__notes__list" }] } });
    assert.equal((await denied.run("mcp__notes__list", {})).success, false);
  });
});
