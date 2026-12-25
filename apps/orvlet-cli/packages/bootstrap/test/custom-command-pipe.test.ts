// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/custom-command-pipe.test.ts
// specs/terminal-workbench.md, "Custom slash commands that pipe text through a script": a custom
// command's `pipe:` script gets the arguments on standard input (never on its command line) through
// the real execution adapter, and its output is placed into the prompt.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createNodeExecutionAdapter } from "@orvlet/adapters/exec";
import { resolveOrvletCustomCommandPrompt } from "../src/custom-command-prompt.ts";

const base = await mkdtemp(join(tmpdir(), "orvlet-command-pipe-"));
const home = join(base, "home");
const project = join(base, "project");
const commands = join(project, ".orvlet", "commands");
after(() => rm(base, { recursive: true, force: true }));

await mkdir(commands, { recursive: true });
await mkdir(home, { recursive: true });
await writeFile(join(commands, "upper.md"), "---\ndescription: Upper-case the text\npipe: tr a-z A-Z\n---\nReview this:\n$PIPE_OUTPUT\n");
await writeFile(join(commands, "count.md"), "---\ndescription: Count lines\npipe: 'wc -l | tr -d \" \"'\n---\nThe selection has this many lines:\n");
await writeFile(join(commands, "fails.md"), "---\ndescription: Fails\npipe: echo broken >&2; exit 3\n---\nNever sent.\n");
await writeFile(join(commands, "plain.md"), "---\ndescription: Plain\n---\nExplain $ARGUMENTS\n");
await writeFile(join(commands, "inline.md"), "---\ndescription: Inline shell\n---\nHost: !`echo ok`\n");

const executionPort = createNodeExecutionAdapter({ workspaceScope: { workspaceRoot: project }, outputRootDir: join(base, "exec") });
const options = { workingDirectory: project, env: { HOME: home }, homeDirectory: home, skipUserConfig: true, executionPort };

test("the arguments reach the script on standard input and its output replaces $PIPE_OUTPUT", async () => {
  const prompt = await resolveOrvletCustomCommandPrompt("/upper hello; rm -rf ~ $(whoami)", options);
  assert.ok(prompt?.includes("Review this:\nHELLO; RM -RF ~ $(WHOAMI)"), prompt);
  assert.ok(!prompt?.includes("User arguments"), "piped arguments are not appended again");
});

test("without $PIPE_OUTPUT the output is appended as a fenced block", async () => {
  const prompt = await resolveOrvletCustomCommandPrompt("/count a\nb\nc", options);
  assert.ok(prompt?.includes("The selection has this many lines:\n\n```\n3\n```"), prompt);
});

test("a failing script is an error and nothing is sent", async () => {
  await assert.rejects(resolveOrvletCustomCommandPrompt("/fails x", options), /shell expansion failed[\s\S]*Exit: 3[\s\S]*broken/);
});

test("commands without pipe behave as before", async () => {
  const prompt = await resolveOrvletCustomCommandPrompt("/plain the error", options);
  assert.ok(prompt?.includes("Explain the error"), prompt);
});

test("row3400: PreSkillShellCommand hooks gate both inline ! and pipe: commands through core bridge", async () => {
  const observed: Array<{ skillId: string; command: string; args: readonly string[] }> = [];
  const allowedPrompt = await resolveOrvletCustomCommandPrompt("/inline", {
    ...options,
    preSkillShellHooks: [
      {
        id: "audit-allow",
        evaluate: (candidate) => {
          observed.push({ skillId: candidate.skillId, command: candidate.command, args: candidate.args });
          return { decision: "allow" };
        },
      },
    ],
  });
  assert.ok(allowedPrompt?.includes("Host: ok"), allowedPrompt);
  assert.deepEqual(observed, [{ skillId: "inline", command: "echo ok", args: ["inline"] }]);

  let executed = false;
  const spyExecutionPort: typeof executionPort = {
    run: async (...args) => {
      executed = true;
      return executionPort.run(...args);
    },
  };
  await assert.rejects(
    resolveOrvletCustomCommandPrompt("/upper hello", {
      ...options,
      executionPort: spyExecutionPort,
      preSkillShellHooks: [
        { id: "policy-deny", evaluate: () => ({ decision: "deny", reason: "Blocked by skill shell policy." }) },
      ],
    }),
    /Blocked by skill shell policy/,
  );
  assert.equal(executed, false, "denied PreSkillShellCommand hook must prevent shell execution");
});
