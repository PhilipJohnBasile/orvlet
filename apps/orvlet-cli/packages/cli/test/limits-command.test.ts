// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/limits-command.test.ts
// /limits in the CLI command center (specs/rate-limits-and-reset.md): local, no prompt.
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

test("/limits parses and is in /help", () => {
  assert.equal((parseSlashCommand("/limits") as { name?: string })?.name, "limits");
  assert.match(formatSlashCommandHelp(), /\/limits: Show provider rate limits and reset times\./u);
});

test("/limits prints each provider's reported windows without prompting the model", async () => {
  const future = new Date(Date.now() + 45_000).toISOString();
  const { submit, prompts } = center({
    readProviderRateLimits: async () => [
      {
        providerId: "openai",
        observedAt: new Date().toISOString(),
        httpStatus: 200,
        windows: [{ name: "requests", limit: 5000, remaining: 4999, resetAt: future, reset: "45s" }],
      },
    ],
  });
  const result = await submit("/limits");
  const lines = (result.response ?? "").split("\n");
  assert.match(lines[0]!, /never estimated/u);
  assert.match(lines[1]!, /^openai · reported .+ · HTTP 200$/u);
  assert.match(lines[2]!, /^ {2}Requests: 4,999 of 5,000 left · resets .+ \(in (44|45) s\)$/u);
  assert.equal(prompts(), 0);
});

test("/limits without records, with arguments, or without support", async () => {
  assert.equal(
    (await center({ readProviderRateLimits: async () => [] }).submit("/limits")).response,
    "No provider has reported rate limits since this session started.",
  );
  assert.equal((await center({ readProviderRateLimits: async () => [] }).submit("/limits x")).response, "Usage: /limits");
  assert.equal(
    (await center({}).submit("/limits")).response,
    "Provider rate limits are not available in this client.",
  );
});
