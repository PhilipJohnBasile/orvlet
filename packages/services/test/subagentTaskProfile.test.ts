// Run with: pnpm exec tsx --test packages/services/test/subagentTaskProfile.test.ts
// specs/agent-profiles.md: the Host reads and writes the task-profile fields of an agent file.
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseSubagentMarkdown,
  serializeSubagentMarkdown,
} from "../src/subagents/subagentMarkdown.js";

test("prompt size and the permission default are read, written back and validated", () => {
  const content = serializeSubagentMarkdown({
    name: "cheap-docs",
    description: "Docs on a small model",
    systemPrompt: "Short answers.",
    modelSelection: { providerId: "local", modelId: "small", options: { reasoningLevel: "low" } },
    promptProfile: "compact",
    defaultPermissionMode: "edit",
  });
  const parsed = parseSubagentMarkdown({ content, path: "/u/agents/cheap-docs.md", scope: "user" });
  assert.equal(parsed.agent?.promptProfile, "compact");
  assert.equal(parsed.agent?.defaultPermissionMode, "edit");
  assert.equal(parsed.agent?.modelSelection?.options?.reasoningLevel, "low");
  const odd = parseSubagentMarkdown({
    content: "---\nname: odd\ndescription: d\npromptProfile: huge\ndefaultPermissionMode: FULL\n---\nBody\n",
    path: "/u/agents/odd.md",
    scope: "workspace",
  });
  assert.equal(odd.agent?.promptProfile, undefined);
  assert.equal(odd.agent?.defaultPermissionMode, "full");
});

test("the per-agent memory scope is read, written back and validated", () => {
  const content = serializeSubagentMarkdown({
    name: "researcher",
    description: "Keeps notes",
    systemPrompt: "Research.",
    memory: "project",
  });
  assert.match(content, /\nmemory: project\n/);
  const parsed = parseSubagentMarkdown({ content, path: "/u/agents/researcher.md", scope: "user" });
  assert.equal(parsed.agent?.memory, "project");
  const odd = parseSubagentMarkdown({
    content: "---\nname: odd\ndescription: d\nmemory: everywhere\n---\nBody\n",
    path: "/u/agents/odd.md",
    scope: "user",
  });
  assert.equal(odd.agent?.memory, undefined);
  const upper = parseSubagentMarkdown({ content: "---\nname: up\ndescription: d\nmemory: LOCAL\n---\nB\n", path: "/u/agents/up.md", scope: "user" });
  assert.equal(upper.agent?.memory, "local");
});

test("the avatar glyph is read, written back and capped at eight characters (bot rooms)", () => {
  const content = serializeSubagentMarkdown({
    name: "scout",
    description: "Explores fast",
    systemPrompt: "Scout.",
    avatar: "SC",
  });
  assert.match(content, /\navatar: SC\n/);
  const parsed = parseSubagentMarkdown({ content, path: "/u/agents/scout.md", scope: "user" });
  assert.equal(parsed.agent?.avatar, "SC");
  const long = parseSubagentMarkdown({
    content: "---\nname: wide\ndescription: d\navatar: waytoolongglyph\n---\nBody\n",
    path: "/u/agents/wide.md",
    scope: "user",
  });
  assert.equal(long.agent?.avatar, undefined);
});
