// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/agent-profile-main.test.ts
// Main-agent profiles (specs/agent-profiles.md): resolution, tool lists, the read-only permission
// gate in every mode including Full access, and the instructions section.
import assert from "node:assert/strict";
import test from "node:test";
import type { CollaborationMode } from "@orvlet/contracts";
import {
  applyMainAgentProfileToolLists,
  MainAgentProfileNotFoundError,
  resolveMainAgentProfileSnapshot,
  sanitizeMainAgentProfileInstructions,
} from "../src/agent-profile/main-agent-profile.ts";
import { buildAgentProfileSection } from "../src/context/sections/agent-profile.ts";
import { PermissionService } from "../src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { parseAgentProfileFromMarkdown, type AgentProfile } from "../src/subagent/profile.ts";
import { resolveRuntimePromptProfile } from "../src/runtime/helpers/prompt-profile.ts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { registerMcpResourceTools } from "../src/mcp/resource-tools.ts";
import { resolveSubagentMcpAccess } from "../src/runtime/methods/subagent.ts";
import { resolveProfileMcpServerScope } from "../src/mcp/profile-server-scope.ts";

function markdownProfile(content: string, source: AgentProfile["source"] = "project"): AgentProfile {
  const parsed = parseAgentProfileFromMarkdown({ content, source, path: "/p/.orvlet/agents/x.md" });
  assert.ok(parsed.profile, parsed.diagnostic?.message);
  return parsed.profile;
}

test("default is no profile; built-ins resolve to fixed snapshots", () => {
  assert.equal(resolveMainAgentProfileSnapshot("default", []), null);
  const reviewer = resolveMainAgentProfileSnapshot("reviewer", []);
  assert.equal(reviewer?.readOnly, true);
  assert.ok(reviewer?.toolDisallowlist.includes("Edit"));
  assert.ok(reviewer?.toolDisallowlist.includes("Write"));
  assert.ok(reviewer?.toolDisallowlist.includes("CreateWorkflow"));
  assert.equal(reviewer?.toolAllowlist, undefined);
  const planner = resolveMainAgentProfileSnapshot("planner", []);
  assert.equal(planner?.planOnStart, true);
  assert.equal(planner?.readOnly, false);
});

test("the Orchestrator only adds routing instructions: no restrictions, model or permission fields", () => {
  const orchestrator = resolveMainAgentProfileSnapshot("orchestrator", []);
  assert.ok(orchestrator);
  assert.deepEqual(
    { ...orchestrator, instructions: undefined },
    {
      version: 1,
      id: "orchestrator",
      name: "Orchestrator",
      instructions: undefined,
      toolDisallowlist: [],
      readOnly: false,
      planOnStart: false,
    },
  );
  assert.match(orchestrator.instructions, /Route:/u);
  assert.match(orchestrator.instructions, /deep-research/u);
  assert.match(orchestrator.instructions, /teamwork/u);
  assert.match(orchestrator.instructions, /Explore/u);
  assert.match(orchestrator.instructions, /never change the permission mode, never ask for Full access/u);
  assert.equal(sanitizeMainAgentProfileInstructions(orchestrator.instructions), orchestrator.instructions);
  const section = buildAgentProfileSection(orchestrator);
  assert.match(section?.content ?? "", /^# Agent profile: Orchestrator\n/u);
});

test("a Markdown profile keeps tools, hidden tools, model, plan mode and instructions only", () => {
  const profile = markdownProfile(`---
name: docs-writer
description: Writes documentation
tools: Read, Grep, Edit
disallowedTools: Bash
model: local-llama/qwen
permissionMode: plan
maxTurns: 3
---
Write docs in plain English.\u0007
`);
  const snapshot = resolveMainAgentProfileSnapshot("custom:docs-writer", [profile]);
  assert.deepEqual(snapshot?.toolAllowlist, ["Read", "Grep", "Edit"]);
  assert.deepEqual(snapshot?.toolDisallowlist, ["Bash"]);
  assert.equal(snapshot?.planOnStart, true);
  assert.equal(snapshot?.readOnly, false);
  assert.equal(snapshot?.instructions, "Write docs in plain English.");
  assert.equal(snapshot?.modelSelection?.modelId, "qwen");
});

test("a custom main-agent profile snapshots its memory scope and skill allowlist", () => {
  const profile = markdownProfile(
    `---
name: isolated-docs
description: Writes docs with its own local data
memory: user
skills:
  - docs-reference
  - research:local-guides
---
Write docs.
`,
    "user",
  );
  const snapshot = resolveMainAgentProfileSnapshot("custom:isolated-docs", [profile]);
  assert.equal(snapshot?.memory, "user");
  assert.deepEqual(snapshot?.skills, ["docs-reference", "research:local-guides"]);

  const noSkills = markdownProfile(
    `---
name: no-skills
description: No skills
skills: []
---
Body`,
    "user",
  );
  assert.deepEqual(resolveMainAgentProfileSnapshot("custom:no-skills", [noSkills])?.skills, []);
});

test("a project profile cannot select user-wide memory", () => {
  const parsed = parseAgentProfileFromMarkdown({
    content: "---\nname: project-docs\ndescription: Docs\nmemory: user\n---\nBody",
    source: "project",
  });
  assert.equal(parsed.profile?.memory, undefined);
  assert.equal(parsed.diagnostic?.code, "agent_project_user_memory_ignored");
});

test("permission modes that could widen are ignored, and unknown ids fail", () => {
  const profile = markdownProfile(
    `---
name: fast
description: d
permissionMode: auto
tools: "*"
---
Body`,
    "user",
  );
  const snapshot = resolveMainAgentProfileSnapshot("custom:fast", [profile]);
  assert.equal(snapshot?.planOnStart, false);
  assert.equal(snapshot?.toolAllowlist, undefined);
  assert.throws(() => resolveMainAgentProfileSnapshot("custom:missing", [profile]), MainAgentProfileNotFoundError);
});

test("a later profile of the same name (project after user) wins", () => {
  const user = markdownProfile("---\nname: r\ndescription: user\n---\nUser body", "user");
  const project = markdownProfile("---\nname: r\ndescription: project\n---\nProject body", "project");
  assert.equal(resolveMainAgentProfileSnapshot("custom:r", [user, project])?.instructions, "Project body");
});

test("tool lists: the allowlist is intersected, never widened; the denylist is extended", () => {
  const snapshot = {
    version: 1 as const,
    id: "custom:x",
    name: "x",
    instructions: "",
    toolAllowlist: ["Read", "Grep", "Edit"],
    toolDisallowlist: ["Bash"],
    readOnly: false,
    planOnStart: false,
  };
  assert.deepEqual(applyMainAgentProfileToolLists({}, snapshot), {
    toolAllowlist: ["Read", "Grep", "Edit"],
    toolDisallowlist: ["Bash"],
  });
  assert.deepEqual(
    applyMainAgentProfileToolLists(
      { toolAllowlist: ["Read", "Write"], toolDisallowlist: ["WebFetch"] },
      snapshot,
    ),
    { toolAllowlist: ["Read"], toolDisallowlist: ["WebFetch", "Bash"] },
  );
});

function decideBash(command: string, mode: CollaborationMode, readOnlyProfileName?: string) {
  const input = { command };
  const capability = resolveRuntimePermissionCapability(bashToolEntry, input, {
    workspaceRoot: "/work",
    workingDirectory: "/work",
  });
  return new PermissionService().checkPermission(
    {
      toolName: "Bash",
      input,
      riskLevel: "high",
      mode,
      ...(readOnlyProfileName ? { readOnlyProfileName } : {}),
    },
    capability,
    null,
  );
}

test("a read-only profile denies writing commands in every mode, including Full access", () => {
  for (const mode of ["build", "edit", "yolo"] as const) {
    const decision = decideBash("rm -rf build", mode, "Reviewer");
    assert.equal(decision.decision, "deny", mode);
    assert.equal(decision.ruleId, "profile.readOnly");
    assert.equal(decision.reason, "The Reviewer profile only allows read-only tools.");
  }
  // Without the profile, Full access still allows it (the gate is the profile's, not a new rule).
  assert.equal(decideBash("rm -rf build", "yolo").decision, "allow");
});

test("a read-only profile lets read-only commands through the normal checks", () => {
  // The same read-only classification plan mode uses.
  assert.equal(decideBash("ls -la", "build", "Reviewer").decision, "allow");
  assert.equal(decideBash("cat package.json", "yolo", "Reviewer").decision, "allow");
});

test("a read-only profile denies non-read-only built-in tools and allows session controls", () => {
  const service = new PermissionService();
  const write = service.checkPermission(
    { toolName: "Write", input: { file_path: "/work/a", content: "x" }, riskLevel: "medium", mode: "yolo", readOnlyProfileName: "Reviewer" },
    { readOnly: false, destructive: false, needsApproval: true, sideEffectScope: "workspace" },
    null,
  );
  assert.equal(write.decision, "deny");
  const todo = service.checkPermission(
    { toolName: "TodoWrite", input: {}, riskLevel: "low", mode: "build", readOnlyProfileName: "Reviewer" },
    { readOnly: false, destructive: false, needsApproval: false, sideEffectScope: "session", allowedInPlanMode: true },
    null,
  );
  assert.notEqual(todo.decision, "deny");
});

test("instructions are sanitized, capped and emitted as a stable system section", () => {
  assert.equal(sanitizeMainAgentProfileInstructions(" a\u0000b \r\n c "), "ab \n c");
  assert.equal(sanitizeMainAgentProfileInstructions("x".repeat(9000)).length, 8000);
  const section = buildAgentProfileSection({ name: "Reviewer", instructions: "Review only." });
  assert.equal(section?.content, "# Agent profile: Reviewer\nReview only.");
  assert.equal(section?.injectionTarget, "system");
  assert.equal(buildAgentProfileSection({ name: "Empty", instructions: "  " }), null);
  assert.equal(buildAgentProfileSection(undefined), null);
});

// ── Task defaults (specs/agent-profiles.md, "Default permission mode" and fields) ─────────────

test("prompt size, reasoning effort and MCP servers reach the snapshot; the permission default does not", () => {
  const profile = markdownProfile(
    `---
name: cheap-docs
description: Documentation on a small model
model: local-llama/qwen
thoughtLevel: low
promptProfile: Compact
defaultPermissionMode: full
mcpServers:
  - github
  - github
---
Keep answers short.
`,
    "user",
  );
  assert.equal(profile.promptProfile, "compact");
  assert.equal(profile.defaultPermissionMode, "full");
  const snapshot = resolveMainAgentProfileSnapshot("custom:cheap-docs", [profile]);
  assert.equal(snapshot?.promptProfile, "compact");
  assert.deepEqual(snapshot?.mcpServers, ["github"]);
  assert.equal(snapshot?.modelSelection?.options?.reasoningLevel, "low");
  // The runtime part never carries a permission: the composer applies the default under its rules.
  assert.equal(JSON.stringify(snapshot).includes("defaultPermissionMode"), false);
  assert.equal(JSON.stringify(snapshot).includes("yolo"), false);
  assert.equal(snapshot?.readOnly, false);
  assert.equal(snapshot?.planOnStart, false);
});

test("an unknown prompt size or permission default is ignored", () => {
  const profile = markdownProfile(`---
name: odd
description: Odd values
promptProfile: huge
defaultPermissionMode: bypassPermissions
---
Body.
`);
  assert.equal(profile.promptProfile, undefined);
  assert.equal(profile.defaultPermissionMode, undefined);
  const snapshot = resolveMainAgentProfileSnapshot("custom:odd", [profile]);
  assert.equal(snapshot?.promptProfile, undefined);
  assert.equal(snapshot?.mcpServers, undefined);
});

test("the profile's prompt size applies to the main agent only", () => {
  const model = { promptProfile: "full" } as never;
  const main = { config: { agentProfile: { id: "custom:x", name: "x", instructions: "", readOnly: false, promptProfile: "minimal" } } };
  assert.equal(resolveRuntimePromptProfile(main as never, model), "minimal");
  assert.equal(resolveRuntimePromptProfile({ config: {} } as never, model), "full");
  const subagent = { config: { ...main.config, subagentContext: {} } };
  assert.equal(resolveRuntimePromptProfile(subagent as never, model), undefined);
});

test("an MCP server list hides other servers' tools but never the built-in servers", () => {
  const registered: string[] = [];
  const registry = { register: (entry: { metadata: { name: string } }) => registered.push(entry.metadata.name) };
  const descriptor = (serverName: string, toolName: string) => ({
    serverName,
    toolName,
    description: `${toolName} tool`,
    inputSchema: { type: "object", properties: {} },
  });
  const names = registerMcpTools(
    registry as never,
    {} as never,
    [
      descriptor("github", "search"),
      descriptor("slack", "post"),
      descriptor("node_repl", "js"),
      descriptor("apple_data", "calendar_events"),
    ] as never,
    { allowedServers: ["github"], builtInServers: ["node_repl", "apple_data"] },
  );
  assert.deepEqual(names.sort(), ["mcp__apple_data__calendar_events", "mcp__github__search", "mcp__node_repl__js"]);
  registered.length = 0;
  // No list keeps every server.
  assert.equal(
    registerMcpTools(registry as never, {} as never, [descriptor("slack", "post")] as never, {}).length,
    1,
  );
});

test("a user or project server with a built-in server's name follows the profile's MCP list", async () => {
  const registered: string[] = [];
  const registry = {
    register: (entry: { metadata: { name: string } }) => registered.push(entry.metadata.name),
    get: () => undefined,
  };
  const descriptor = (serverName: string, toolName: string) => ({
    serverName,
    toolName,
    description: `${toolName} tool`,
    inputSchema: { type: "object", properties: {} },
  });
  const descriptors = [
    descriptor("github", "search"),
    descriptor("node_repl", "js"),
    descriptor("apple_data", "calendar_events"),
    descriptor("computer-use", "click"),
    descriptor("computer_use", "type"),
  ];
  // No built-in server was supplied by the Host: every one of these names is a configured server.
  assert.deepEqual(
    registerMcpTools(registry as never, {} as never, descriptors as never, {
      allowedServers: ["github"],
      builtInServers: [],
    }),
    ["mcp__github__search"],
  );
  // Only the servers the Host actually supplied as built-in are exempt.
  assert.deepEqual(
    registerMcpTools(registry as never, {} as never, descriptors as never, {
      allowedServers: ["github"],
      builtInServers: ["apple_data"],
    }).sort(),
    ["mcp__apple_data__calendar_events", "mcp__github__search"],
  );
  // The resource tools follow the same rule.
  const port = {
    status: async () => ({}),
    listResourceServers: async () => ["node_repl"],
    listResources: async () => ({ resources: [], templates: [], errors: [] }),
    readResource: async () => ({ contents: [] }),
  };
  assert.deepEqual(
    await registerMcpResourceTools(registry as never, port as never, { allowedServers: ["github"], builtInServers: [] }),
    [],
  );
});

test("the profile MCP scope adds only the servers named as built-in", () => {
  const scope = resolveProfileMcpServerScope(["github"], ["node_repl"]);
  assert.deepEqual([...(scope ?? [])].sort(), ["github", "node_repl"]);
  assert.deepEqual([...(resolveProfileMcpServerScope(["github"], undefined) ?? [])], ["github"]);
  assert.equal(resolveProfileMcpServerScope(undefined, ["node_repl"]), undefined);
});

test("an MCP server list also limits the resource tools to the listed servers", async () => {
  const registered: Array<{ metadata: { name: string }; handler: (input: unknown, context: unknown) => Promise<unknown> }> = [];
  const registry = {
    register: (entry: (typeof registered)[number]) => registered.push(entry),
    get: (name: string) => registered.find((entry) => entry.metadata.name === name),
  };
  const reads: string[] = [];
  const port = {
    status: async () => ({ github: { status: "connected" }, slack: { status: "connected" } }),
    listResourceServers: async () => ["github", "slack"],
    listResources: async () => ({
      resources: [
        { serverName: "github", uri: "gh://issue/1", name: "Issue" },
        { serverName: "slack", uri: "slack://dm/secret", name: "DM" },
      ],
      templates: [],
      errors: [],
    }),
    readResource: async (request: { serverName: string; uri: string }) => {
      reads.push(request.serverName);
      return { contents: [{ uri: request.uri, text: "content" }] };
    },
  };
  const names = await registerMcpResourceTools(registry as never, port as never, { allowedServers: ["github"] });
  assert.deepEqual(names.sort(), ["ListMcpResources", "ReadMcpResource"]);
  const context = { abortSignal: new AbortController().signal };
  const listing = (await registry.get("ListMcpResources")!.handler({}, context)) as { text: string };
  assert.equal(listing.text.includes("slack"), false, listing.text);
  assert.equal(listing.text.includes("gh://issue/1"), true);
  await assert.rejects(registry.get("ListMcpResources")!.handler({ server: "slack" }, context));
  await assert.rejects(registry.get("ReadMcpResource")!.handler({ server: "slack", uri: "slack://dm/secret" }, context));
  assert.deepEqual(reads, []);
  // Only hidden servers offer resources: no resource tools at all.
  registered.length = 0;
  assert.deepEqual(
    await registerMcpResourceTools(registry as never, { ...port, listResourceServers: async () => ["slack"] } as never, {
      allowedServers: ["github"],
    }),
    [],
  );
});

test("a subagent never borrows an MCP server the task's profile hides", async () => {
  const descriptor = (serverName: string, toolName: string) => ({
    serverName,
    toolName,
    description: `${toolName} tool`,
    inputSchema: { type: "object", properties: {} },
  });
  const snapshot = {
    statuses: { github: { status: "connected" }, slack: { status: "connected" } },
    tools: [descriptor("github", "search"), descriptor("slack", "post")],
  };
  const calls: string[] = [];
  const parent = {
    config: { agentProfile: { id: "custom:docs", name: "docs", instructions: "", readOnly: false, mcpServers: ["github"] } },
    mcpPort: {
      status: async () => snapshot.statuses,
      callTool: async (request: { serverName: string }) => {
        calls.push(request.serverName);
        return { content: [] };
      },
    },
    mcpStartupPromise: Promise.resolve(snapshot),
  };
  // A subagent that inherits every tool sees only the profile's servers.
  const inherited = await resolveSubagentMcpAccess.call(parent as never, {
    allowedTools: [],
    profile: {},
    agentType: "general-purpose",
  } as never);
  assert.deepEqual(inherited.snapshot?.tools.map((tool) => tool.serverName), ["github"]);
  await assert.rejects(inherited.port!.callTool({ serverName: "slack", toolName: "post" } as never));
  assert.deepEqual(calls, []);
  // A subagent profile naming the hidden server cannot reach it either.
  await assert.rejects(
    resolveSubagentMcpAccess.call(parent as never, {
      allowedTools: [],
      profile: { mcpServers: ["slack"] },
      agentType: "slack-bot",
    } as never),
    /slack/u,
  );
  // Without a profile list every server stays available.
  const open = await resolveSubagentMcpAccess.call({ ...parent, config: {} } as never, {
    allowedTools: [],
    profile: {},
    agentType: "general-purpose",
  } as never);
  assert.deepEqual(open.snapshot?.tools.map((tool) => tool.serverName).sort(), ["github", "slack"]);
});
