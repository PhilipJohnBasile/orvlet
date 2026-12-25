// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/skill-run-settings-row1834.test.ts
// specs/skill-run-settings.md (row 1834): a skill's `effort`, `disallowed-tools` and `memory` are
// honoured while it runs (until the turn ends), and an agent definition's `effort` is parsed, through
// a real runtime with a scripted model and the real skill adapter on a project folder.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { InMemorySessionEventStore, type Model, type ModelRequest, type ModelTextResult, type SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { NodeSkillAdapter, parseSkillRunSettings } from "../../adapters/src/skills/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { parseAgentProfileFromMarkdown } from "../src/subagent/profile.ts";

const SKILL = (extra: string) => `---\nname: careful\ndescription: Work carefully on risky changes.\n${extra}---\n\nCheck twice before you change anything.\n`;

interface Recorded {
  tools: string[];
  effort: string | undefined;
  messages: string;
}

async function harness(t: TestContext, skillFrontmatter: string, options: { memory?: boolean } = {}) {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-skill-run-"));
  const workspace = await realpath(temporary);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await mkdir(join(workspace, ".agents", "skills", "careful"), { recursive: true });
  await writeFile(join(workspace, ".agents", "skills", "careful", "SKILL.md"), SKILL(skillFrontmatter));
  const storageRoot = join(workspace, "storage");
  await mkdir(storageRoot, { recursive: true });
  const recorded: Recorded[] = [];
  function createModel(effort: string | undefined): Model {
    const respond = (request: ModelRequest): ModelTextResult => {
      recorded.push({ tools: (request.tools ?? []).map((tool) => tool.name), effort, messages: JSON.stringify(request.messages) });
      const loaded = recorded.at(-1)!.messages.includes("skill_content") || recorded.length > 4;
      if (!loaded) {
        return { text: "", finishReason: "tool_calls", usage: { inputTokens: 5, outputTokens: 1 }, toolCalls: [{ id: "skill-1", name: "Skill", input: { skill: "careful" } }] };
      }
      return { text: "Done carefully.", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 1 } };
    };
    return {
      providerId: "fixture",
      modelId: "skills",
      options: effort ? { reasoningLevel: effort } : {},
      promptProfile: "full",
      properties: { contextWindow: 131072, supportsToolCall: true, supportsMidConversationSystem: true, inputFormat: { supportsImage: false }, outputFormat: {} },
      optionSpecs: { maxOutputTokens: { max: 2048 }, reasoningLevel: { values: ["low", "high"] } },
      bind: (bound?: { reasoningLevel?: string }) => createModel(bound?.reasoningLevel),
      async generateText(request: ModelRequest) {
        return respond(request);
      },
      async *streamText(request: ModelRequest) {
        const result = respond(request);
        for (const toolCall of result.toolCalls ?? []) {
          yield { type: "tool_input_start", id: toolCall.id, toolName: toolCall.name };
          yield { type: "tool_input_delta", id: toolCall.id, delta: JSON.stringify(toolCall.input) };
          yield { type: "tool_input_end", id: toolCall.id };
          yield { type: "tool_call", toolCall };
        }
        if (result.text) yield { type: "text_delta", text: result.text };
        yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
      },
    } as unknown as Model;
  }
  const runtime = new AgentRuntime(
    `skill-run-${Math.random().toString(36).slice(2)}` as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      promptProfile: "full",
      modelSelection: { providerId: "fixture", modelId: "skills" },
      modelStreaming: "off",
      streamingToolExecution: "off",
      mode: "full",
      ...(options.memory ? { memory: { enabled: true, storageRoot, cliStorageRoot: storageRoot } } : {}),
    } as never,
    {
      eventStore: new InMemorySessionEventStore(),
      modelFactory: () => createModel(undefined),
      fileSystemPort: new NodeFileSystemAdapter(),
      skillPort: new NodeSkillAdapter({ homeDirectory: join(workspace, "home") }),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
    },
  );
  t.after(() => runtime.beginShutdown());
  return { runtime, recorded, workspace, storageRoot };
}

test("frontmatter keys become the skill's run settings; invalid values are ignored", () => {
  assert.deepEqual(parseSkillRunSettings({ effort: "HIGH", "disallowed-tools": "Bash, WebFetch(domain:x.com) Write", memory: "project" }, "project"), {
    effort: "high",
    disallowedTools: ["Bash", "WebFetch", "Write"],
    memory: "project",
  });
  assert.deepEqual(parseSkillRunSettings({ effort: "max effort!!", memory: "global" }, "user"), {});
  assert.equal(parseSkillRunSettings({ memory: "user" }, "project").memory, undefined, "a project skill cannot use user-wide memory");
  assert.equal(parseSkillRunSettings({ memory: "user" }, "user").memory, "user");
  assert.deepEqual(parseSkillRunSettings({ disallowedTools: "[Bash, Edit]" }, "user").disallowedTools, ["Bash", "Edit"]);
});

test("while a skill is active its tools are removed and its effort applies, until the turn ends", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, "effort: high\ndisallowed-tools: Bash WebFetch\n");
  const result = await current.runtime.executeTurn("Please use the careful skill.");
  assert.equal(result.response, "Done carefully.");
  const [before, after] = current.recorded;
  assert.ok(before!.tools.includes("Bash") && before!.tools.includes("WebFetch"), "before the skill loads, the tools are offered");
  assert.equal(before!.effort, undefined);
  assert.equal(after!.tools.includes("Bash") || after!.tools.includes("WebFetch"), false, "after it loads, the listed tools are gone");
  assert.ok(after!.tools.includes("Read"), "other tools stay");
  assert.equal(after!.effort, "high", "the model runs at the skill's effort");
  assert.match(after!.messages, /these tools are not available: Bash, WebFetch/u, "the model is told what changed");
  // The next turn starts clean.
  current.recorded.length = 0;
  await current.runtime.executeTurn("Now something else, without a skill.");
  assert.ok(current.recorded[0]!.tools.includes("Bash"), "the next turn offers the tools again");
  assert.equal(current.recorded[0]!.effort, undefined);
});

test("an effort the model does not offer is not applied", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, "effort: xhigh\n");
  await current.runtime.executeTurn("Please use the careful skill.");
  assert.equal(current.recorded.at(-1)!.effort, undefined);
});

test("a skill with a memory scope gets its own persistent memory folder and prompt", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, "memory: project\n", { memory: true });
  await current.runtime.executeTurn("Please use the careful skill.");
  const last = current.recorded.at(-1)!;
  assert.match(last.messages, /<skill_memory scope=\\"project\\">/u);
  assert.match(last.messages, /Persistent Agent Memory/u);
  assert.deepEqual(await readdir(join(current.workspace, ".orvlet", "agent-memory")), ["skill-careful"], "the folder exists under the project's agent memory root");
  // A project skill cannot reach the user-wide memory root.
  const userScope = await harness(t, "memory: user\n", { memory: true });
  await userScope.runtime.executeTurn("Please use the careful skill.");
  assert.doesNotMatch(userScope.recorded.at(-1)!.messages, /skill_memory/u);
  // Without memory configured for the project nothing is added.
  const without = await harness(t, "memory: project\n");
  await without.runtime.executeTurn("Please use the careful skill.");
  assert.doesNotMatch(without.recorded.at(-1)!.messages, /skill_memory/u);
});

test("an agent definition can set an effort level", () => {
  const parsed = parseAgentProfileFromMarkdown({
    content: "---\nname: deep\ndescription: Thinks hard.\neffort: HIGH\ndisallowedTools: Bash\nmemory: project\n---\nPrompt.",
    source: "user",
  });
  assert.equal(parsed.profile?.effort, "high");
  assert.deepEqual(parsed.profile?.disallowedTools, ["Bash"]);
  assert.equal(parsed.profile?.memory, "project");
  assert.equal(parseAgentProfileFromMarkdown({ content: "---\nname: x\ndescription: y\neffort: not a level\n---\nP", source: "user" }).profile?.effort, undefined);
});

async function runWithEffortAgent(t: TestContext, reasoningLevels: string[]) {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-agent-effort-"));
  const workspace = await realpath(temporary);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const selections: Array<string | undefined> = [];
  const calls: string[] = [];
  const childLevels: Array<string | undefined> = [];
  const model = (level: string | undefined): Model =>
    ({
      providerId: "fixture",
      modelId: "agents",
      options: level ? { reasoningLevel: level } : {},
      promptProfile: "full",
      properties: { contextWindow: 131072, supportsToolCall: true, supportsMidConversationSystem: true, inputFormat: { supportsImage: false }, outputFormat: {} },
      optionSpecs: { maxOutputTokens: { max: 2048 }, reasoningLevel: { values: reasoningLevels } },
      bind: (bound?: { reasoningLevel?: string }) => model(bound?.reasoningLevel),
      async generateText(request: ModelRequest): Promise<ModelTextResult> {
        const text = JSON.stringify(request.messages);
        const isChild = text.includes("CHILD-TASK") && !text.includes("toolCalls");
        calls.push(isChild ? "child" : "parent");
        if (isChild) childLevels.push(level);
        if (text.includes("CHILD-TASK")) return { text: "child done", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 1 } };
        if (text.includes("child done")) return { text: "all done", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 1 } };
        return { text: "", finishReason: "tool_calls", usage: { inputTokens: 5, outputTokens: 1 }, toolCalls: [{ id: "agent-1", name: "Agent", input: { description: "Think", prompt: "CHILD-TASK", subagent_type: "deep" } }] };
      },
      async *streamText(request: ModelRequest) {
        const result = await this.generateText(request);
        for (const toolCall of result.toolCalls ?? []) yield { type: "tool_call", toolCall };
        if (result.text) yield { type: "text_delta", text: result.text };
        yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
      },
    }) as unknown as Model;
  const runtime = new AgentRuntime(
    `agent-effort-${Math.random().toString(36).slice(2)}` as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      promptProfile: "full",
      modelSelection: { providerId: "fixture", modelId: "agents" },
      modelStreaming: "off",
      streamingToolExecution: "off",
      mode: "full",
      subagents: { enabled: true, maxTurns: 6, maxDepth: 1, profiles: [{ name: "deep", description: "Thinks hard.", systemPrompt: "Think.", source: "user", effort: "high" }] },
    } as never,
    {
      eventStore: new InMemorySessionEventStore(),
      modelFactory: ({ selection }: { selection: { options?: { reasoningLevel?: string } } }) => {
        selections.push(selection.options?.reasoningLevel);
        return model(selection.options?.reasoningLevel);
      },
      modelCatalogPort: { listModels: () => [{ providerId: "fixture", modelId: "agents", reasoningLevels, current: true }] },
      fileSystemPort: new NodeFileSystemAdapter(),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
    } as never,
  );
  t.after(() => runtime.beginShutdown());
  await runtime.executeTurn("Delegate the thinking.");
  return { selections, calls, childLevels };
}

test("a subagent runs at its profile's effort when its model offers the level", { timeout: 60_000 }, async (t) => {
  const offered = await runWithEffortAgent(t, ["low", "high"]);
  assert.ok(offered.calls.includes("child"), "the subagent ran");
  assert.deepEqual(offered.childLevels, ["high"], "the subagent's requests use the profile's effort");
  const unavailable = await runWithEffortAgent(t, ["low"]);
  assert.ok(unavailable.calls.includes("child"));
  assert.deepEqual(unavailable.childLevels, [undefined], "a level the model does not list is never sent");
  assert.equal(unavailable.selections.includes("high"), false);
});
