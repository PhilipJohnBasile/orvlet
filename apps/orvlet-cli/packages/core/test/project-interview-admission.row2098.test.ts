import { createPolicyToolExecutor } from "../src/runtime/helpers/policy-tool-executor.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { PermissionService } from "../src/permission/service.ts";
import type { ToolEntry } from "../src/tool/types.ts";
import { filterTurnLocalRequestEntries } from "../src/runtime/methods/turn-output-token-continuation.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE, type ModelToolContract } from "@orvlet/contracts";
import { projectInterviewTools, projectInterviewSequencePort, clearProjectInterview } from "../src/project-interview/runtime.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.ts";
const tools = ["Skill", "AskUserQuestion", "SpecCreate", "Read", "Write", "SpecEditFrontmatter", "Bash"].map(name => ({ name })) as ModelToolContract[];
function fixture(config: Record<string, unknown> = {}, entries: string[] = [], profile = "full", official = true) {
  const journal: any[] = [];
  const sessionStore = {
    getSession: async () => ({ id: "session", directory: "/project" }),
    sessionEntries: async () => structuredClone(journal),
    appendSessionEntryOnce: async ({ entry }: any, preparation: any) => { preparation.assertCurrent(); journal.push(structuredClone(entry)); return true; },
  };
  const runtime = {
    config, sessionStore, sessionId: "session", branchGeneration: 0, workspaceRoot: "/project", messageHistory: { addEntries() {} },
    skillLoadOutcome: { skills: ["choosing-a-workflow", "starting-a-new-project", "asking-user-questions", "writing-specs", "brainstorming"].map(name => ({ name, qualifiedName: `orvlet-guide:${name}`, pluginId: official ? `orvlet-guide@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}` : "look-alike" })) },
    fileSystemPort: { listDirectory: async () => ({ entries: entries.map(name => ({ name })) }), readTextFile: async () => ({ content: "" }) },
  } as unknown as AgentRuntimeInternal;
  const state = { turnId: "turn", input: "I want to build a tiny desktop app for plants", model: { promptProfile: profile }, turnTraceContext: {}, turnRequestState: { entries: [] } } as unknown as RegularTurnLoopState;
  return { runtime, state };
}
test("production admission requires full official empty-project context", async () => {
  const h = fixture({ compact: { enabled: true } });
  assert.deepEqual((await projectInterviewTools(h.runtime, h.state, tools)).map(tool => tool.name), ["Skill"]);
  assert.equal(h.state.turnRequestState.entries.length, 1);
  assert.equal(filterTurnLocalRequestEntries(h.state.turnRequestState.entries).length, 0, "canonical history never retains the workflow restriction");
  await projectInterviewTools(h.runtime, h.state, tools);
  assert.equal(h.state.turnRequestState.entries.length, 1, "unchanged stage is not repeatedly appended");
  await assert.rejects(projectInterviewSequencePort(h.runtime).admit({ name: "Write", input: {} }, "turn"), /Finish router/);
  h.state.turnRequestState.entries = [];
  await projectInterviewTools(h.runtime, h.state, tools);
  assert.equal(h.state.turnRequestState.entries.length, 1, "compaction restores the active stage");
  clearProjectInterview(h.runtime);
  await assert.rejects(projectInterviewSequencePort(h.runtime).admit({ name: "Write", input: {} }, "turn"), /initialize the current turn/);
});
test("ordinary workflow, gate-off, profiles, existing data and lookalikes stay unrestricted", async () => {
  for (const h of [fixture({ designGateEnabled: false }), fixture({ skillInstructionsEnabled: false }), fixture({ systemPrompt: "User prompt" }), fixture({ workflowActor: {} }), fixture({ taskType: "subagent_child" }), fixture({}, ["README.md"]), fixture({}, ["goal-and-requirements.md"]), fixture({}, [], "compact"), fixture({}, [], "minimal"), fixture({}, [], "full", false)]) {
    assert.equal(await projectInterviewTools(h.runtime, h.state, tools), tools);
    assert.equal(h.state.turnRequestState.entries.length, 0);
  }
  const h = fixture(); h.state.input = "Check the folder";
  assert.equal(await projectInterviewTools(h.runtime, h.state, tools), tools);
  const auto = fixture(); auto.state.automationId = "automation";
  assert.equal(await projectInterviewTools(auto.runtime, auto.state, tools), tools);
});
test("missing tools and listing errors never admit, and a new turn retains enrolled restrictions", async () => {
  const missing = fixture();
  const subset = tools.filter(tool => tool.name !== "SpecCreate");
  assert.equal(await projectInterviewTools(missing.runtime, missing.state, subset), subset);
  const failed = fixture(); failed.runtime.fileSystemPort!.listDirectory = async () => { throw new Error("unavailable"); };
  assert.equal(await projectInterviewTools(failed.runtime, failed.state, tools), tools);
  const h = fixture(); await projectInterviewTools(h.runtime, h.state, tools);
  h.state = { ...h.state, turnId: "next" as never, input: "Explain the weather" };
  assert.deepEqual((await projectInterviewTools(h.runtime, h.state, tools)).map(tool => tool.name), ["Skill"]);
});

test("auxiliary executors sharing the runtime do not inherit the interactive interview", async () => {
  const h = fixture(); await projectInterviewTools(h.runtime, h.state, tools);
  const registry = createToolRegistry(); let ran = false;
  registry.register({ metadata: { name: "AuxiliaryRead", readOnly: true, concurrentSafe: true, sideEffectScope: "none", needsApproval: false },
    inputSchema: { type: "object", properties: {} }, handler: async () => { ran = true; return {}; } } as ToolEntry);
  const executor = createPolicyToolExecutor(h.runtime, { registry, permissionService: new PermissionService(),
    sessionId: "session" as never, turnId: "auxiliary" as never, workingDirectory: "/project", workspaceRoot: "/project", mode: "yolo", emitEvent: async () => {} });
  const result = await executor.execute({ id: "auxiliary-read", name: "AuxiliaryRead", input: {} });
  assert.equal(result.success, true, JSON.stringify(result.error)); assert.equal(ran, true);
  await assert.rejects(projectInterviewSequencePort(h.runtime).admit({ name: "AuxiliaryRead", input: {} }, "turn"), /Finish router/);
});

for (const input of [
  "I want to build an app to check plant watering",
  "Help me create a personal tool to check whether I watered my plants.",
  "I want to build a public product for repair cafes. If I choose research later, please check both named alternatives.",
]) test(`creation-purpose check enters production admission: ${input}`, async () => {
  const h = fixture(); h.state.input = input;
  assert.deepEqual((await projectInterviewTools(h.runtime, h.state, tools)).map(tool => tool.name), ["Skill"]);
  const existing = fixture({}, ["package.json"]); existing.state.input = input;
  assert.equal(await projectInterviewTools(existing.runtime, existing.state, tools), tools);
});

for (const input of [
  "Check my app", "Hello, please check my app; I want to build a replacement app later.", "I want to check my existing app", "Please check the folder; I want to build an app later.",
  "Help me check the current app before deciding whether I want to build a replacement product.",
  "I want to fix my app", "I want to build an app without the interview",
]) test(`maintenance and opt-out stay outside admission: ${input}`, async () => {
  const h = fixture(); h.state.input = input;
  assert.equal(await projectInterviewTools(h.runtime, h.state, tools), tools);
});


test("missing official writing-specs prerequisite does not enroll a new interview", async () => {
  const h = fixture();
  h.runtime.skillLoadOutcome!.skills = h.runtime.skillLoadOutcome!.skills.filter(skill => skill.name !== "writing-specs");
  assert.equal(await projectInterviewTools(h.runtime, h.state, tools), tools);
});
