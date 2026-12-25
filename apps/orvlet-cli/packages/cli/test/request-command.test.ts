// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/request-command.test.ts
// /request in the CLI command center (specs/request-inspector.md): local, no prompt.
import assert from "node:assert/strict";
import test from "node:test";
import { createCommandCenter } from "../src/command-center/create.ts";
import { formatSlashCommandHelp, parseSlashCommand } from "../src/command-center/slash-commands.ts";

function center(app: Record<string, unknown>) {
  let prompts = 0;
  const submit = createCommandCenter({
    getApp: async () =>
      ({
        sessionId: "s",
        traceId: "t",
        submitPrompt: async () => {
          prompts += 1;
          return { response: "model" };
        },
        resume: async () => ({}),
        ...app,
      }) as never,
    resumeApp: async () => {
      throw new Error("not used");
    },
  });
  return {
    submit: async (text: string) => (await submit({ text } as never, {} as never)) as { response?: string },
    prompts: () => prompts,
  };
}

test("/request parses and is in /help", () => {
  assert.equal((parseSlashCommand("/request") as { name?: string })?.name, "request");
  assert.match(formatSlashCommandHelp(), /\/request: Show the last model request \(credentials removed\)\./u);
});

test("/request prints the redacted record without prompting the model", async () => {
  const { submit, prompts } = center({
    readLastModelRequest: async () => ({
      capturedAt: "2026-09-25T10:00:00.000Z",
      purpose: "agent_step",
      providerId: "ollama",
      modelId: "qwen3",
      method: "POST",
      url: "http://127.0.0.1:11434/v1/chat/completions",
      headers: { authorization: "[redacted]" },
      body: { model: "qwen3", messages: [] },
      bodyTruncated: false,
    }),
  });
  const result = await submit("/request");
  assert.match(result.response ?? "", /^Last model request \(agent_step\) to ollama \/ qwen3/u);
  assert.match(result.response ?? "", /"authorization": "\[redacted\]"/u);
  assert.equal(prompts(), 0);
});

test("/request without a request, with arguments, or without support", async () => {
  assert.equal(
    (await center({ readLastModelRequest: async () => null }).submit("/request")).response,
    "No model request since this session started.",
  );
  assert.equal((await center({ readLastModelRequest: async () => null }).submit("/request x")).response, "Usage: /request");
  assert.match((await center({}).submit("/request")).response ?? "", /not available/u);
});
