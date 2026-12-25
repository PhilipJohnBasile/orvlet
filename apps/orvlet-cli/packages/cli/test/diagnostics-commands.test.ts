// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/diagnostics-commands.test.ts
// /context and /doctor in the CLI command center (specs/context-and-doctor.md): local, no prompt.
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
  return { submit: (text: string) => submit({ text } as never, {} as never), prompts: () => prompts };
}

test("both commands parse and are in /help", () => {
  assert.equal(parseSlashCommand("/context")?.type, "known");
  assert.equal((parseSlashCommand("/doctor") as { name?: string })?.name, "doctor");
  const help = formatSlashCommandHelp();
  assert.match(help, /\/context: Show the current context usage breakdown\./);
  assert.match(help, /\/doctor: Check this setup and suggest fixes\./);
});

test("/context formats the runtime's facts without prompting the model", async () => {
  const { submit, prompts } = center({
    getModel: () => "llama/qwen3",
    readContextReportInput: async () => ({
      usedTokens: 4_000,
      windowTokens: 16_384,
      breakdown: [
        { source: "system_prompt", chars: 1_000 },
        { source: "messages", chars: 3_000 },
      ],
    }),
  });
  const result = await submit("/context");
  assert.match(String(result.response), /Context usage · llama\/qwen3/);
  assert.match(String(result.response), /Conversation\s+3,000/);
  assert.equal(prompts(), 0);
  assert.match(String((await submit("/context extra")).response), /Usage: \/context/);
});

test("/context before any request and /doctor output", async () => {
  const { submit, prompts } = center({
    readContextReportInput: async () => ({ usedTokens: 0, windowTokens: 200_000 }),
    runDoctorChecks: async () => ({
      checkedAt: "2026-09-25T00:00:00.000Z",
      durationMs: 5,
      checks: [{ id: "git", title: "Git", status: "fail", detail: "git was not found.", fix: "Install Git." }],
    }),
  });
  assert.match(String((await submit("/context")).response), /No model request has been made/);
  const doctor = String((await submit("/doctor")).response);
  assert.match(doctor, /\[fail\] Git: git was not found\./);
  assert.match(doctor, /Fix: Install Git\./);
  assert.equal(prompts(), 0);
});

test("a client without the facts says so instead of failing", async () => {
  const { submit } = center({});
  assert.match(String((await submit("/doctor")).response), /not available in this client/);
  assert.match(String((await submit("/context")).response), /not available in this client/);
});
