// Row 751: /init resolves to the built-in prompt that makes the agent write the workspace AGENTS.md.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { resolveOrvletBuiltinPromptCommand } from "../src/builtin-prompt-command.js";

test("/init resolves to a prompt targeting the workspace AGENTS.md", () => {
  const prompt = resolveOrvletBuiltinPromptCommand("/init", { workingDirectory: "/work/project" });
  assert.ok(prompt);
  assert.match(prompt, /built-in \/init command/);
  assert.ok(prompt.includes(`Instruction file: ${join("/work/project", "AGENTS.md")}`));
  assert.match(prompt, /Do not write ~\/\.orvlet\/AGENTS\.md/);
  assert.doesNotMatch(prompt, /Additional user instructions/);
});

test("/init carries extra instructions and is case-insensitive", () => {
  const prompt = resolveOrvletBuiltinPromptCommand("  /INIT focus on the build scripts ", {
    workingDirectory: "/w",
  });
  assert.ok(prompt?.includes("Additional user instructions supplied with /init:"));
  assert.ok(prompt?.includes("focus on the build scripts"));
});

test("other input is not a built-in prompt command", () => {
  assert.equal(resolveOrvletBuiltinPromptCommand("/help"), undefined);
  assert.equal(resolveOrvletBuiltinPromptCommand("init"), undefined);
  assert.equal(resolveOrvletBuiltinPromptCommand("please /init"), undefined);
});
