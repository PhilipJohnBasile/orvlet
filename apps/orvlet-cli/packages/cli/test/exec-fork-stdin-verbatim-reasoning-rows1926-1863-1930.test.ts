// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/exec-fork-stdin-verbatim-reasoning-rows1926-1863-1930.test.ts
// specs/client-protocol-extensions.md "Headless fork, stdin and reasoning tokens" (rows 1926, 1930) and
// "Verbatim prompts" (row 1863): the built `orvlet` CLI against a scripted OpenAI-compatible model on
// 127.0.0.1, in an isolated home. Needs `node apps/orvlet-cli/packages/cli/scripts/build.mjs` first.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { appendStdinInput, isPipedStdin, resolveExecPrompt } from "../src/exec-command.ts";
import { summarizeUsage } from "../src/prompt-output-format.ts";
import { parseGlobalArgs } from "../src/arguments.ts";
import { headlessFlagScopeError } from "../src/run-options.ts";
import { CLI_BUNDLE, createIsolatedHome, runCli, startFakeModel, type ModelStep } from "./headless-harness.ts";
import { PassThrough } from "node:stream";

async function withCli(
  script: ModelStep[],
  body: (context: Awaited<ReturnType<typeof createIsolatedHome>> & { model: Awaited<ReturnType<typeof startFakeModel>> }) => Promise<void>,
  options?: Parameters<typeof startFakeModel>[1],
) {
  const model = await startFakeModel(script, options);
  const home = await createIsolatedHome(model.port);
  try {
    await body({ ...home, model });
  } finally {
    await model.close();
    await home.cleanup();
  }
}

const lines = (output: string) => output.split("\n").filter((line) => line.trim().startsWith("{")).map((line) => JSON.parse(line) as Record<string, any>);
const sent = (model: { turnRequests: Record<string, unknown>[] }) => JSON.stringify(model.turnRequests.map((request) => request.messages));

// ---- row 1930: reasoning tokens ------------------------------------------------------------------

test("summarizeUsage always reports reasoning tokens next to input and output tokens", () => {
  assert.deepEqual(summarizeUsage(undefined), { modelRequestCount: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.equal(summarizeUsage({ inputTokens: 7, outputTokens: 3, reasoningTokens: 2, source: "provider", junk: { nested: true } }).reasoningTokens, 2);
  assert.equal(summarizeUsage({ inputTokens: 7 }).reasoningTokens, 0);
  assert.equal("junk" in summarizeUsage({ junk: { nested: true } }), false);
});

test("headless JSON and stream-json report reasoning tokens separately from input and output tokens", { timeout: 120_000 }, async () => {
  const usage = { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, completion_tokens_details: { reasoning_tokens: 25 } };
  await withCli([{ text: "Answer one." }, { text: "Answer two." }], async ({ env, workspace }) => {
    const json = await runCli(["-p", "think hard", "--cwd", workspace, "--output-format", "json"], { env, cwd: workspace });
    assert.equal(json.code, 0, json.stderr);
    const summary = JSON.parse(json.stdout) as { usage: Record<string, number> };
    assert.equal(summary.usage.reasoningTokens, 25, json.stdout);
    assert.equal(summary.usage.inputTokens, 100);
    assert.ok(summary.usage.outputTokens >= 15 && summary.usage.outputTokens <= 40, `output tokens ${summary.usage.outputTokens}`);
    assert.equal(summary.usage.totalTokens, 140);

    const streamed = await runCli(["exec", "--cwd", workspace, "--json", "again"], { env, cwd: workspace });
    assert.equal(streamed.code, 0, streamed.stderr);
    const events = lines(streamed.stdout);
    const result = events.at(-1)!;
    assert.equal(result.type, "result");
    assert.equal(result.usage.reasoningTokens, 25);
    assert.equal(result.usage.inputTokens, 100);
    const completed = events.find((event) => JSON.stringify(event).includes("turn.completed"));
    assert.ok(completed, "the stream carries the turn's completion event");
    assert.match(JSON.stringify(completed), /"reasoningTokens":25/u, "each turn's completion event reports its reasoning tokens");
  }, { usage });
});

test("a model that reports no reasoning tokens gives an explicit zero", { timeout: 120_000 }, async () => {
  await withCli([{ text: "Plain answer." }], async ({ env, workspace }) => {
    const json = await runCli(["-p", "plain", "--cwd", workspace, "--json"], { env, cwd: workspace });
    assert.equal(json.code, 0, json.stderr);
    const summary = JSON.parse(json.stdout) as { usage: Record<string, number> };
    assert.equal(summary.usage.reasoningTokens, 0);
    assert.equal(summary.usage.inputTokens, 10);
    assert.equal(summary.usage.outputTokens, 5);
  });
});

// ---- row 1926: prompt plus piped stdin ----------------------------------------------------------

test("a prompt argument and standard input combine; only pipes and files are read without an explicit -", async () => {
  assert.equal(appendStdinInput("Summarize", "line one\nline two\n"), "Summarize\n\n<stdin>\nline one\nline two\n</stdin>");
  assert.equal(appendStdinInput("Summarize", "  \n"), "Summarize");
  const stdinOf = (text: string) => {
    const stream = new PassThrough();
    stream.end(text);
    return stream;
  };
  assert.equal(await resolveExecPrompt(["Summarize", "-"], stdinOf("data\n")), "Summarize\n\n<stdin>\ndata\n</stdin>");
  assert.equal(await resolveExecPrompt(["Summarize"], stdinOf("never read")), "Summarize", "an injected stream is not read unasked");
  assert.equal(await resolveExecPrompt(["Summarize"], stdinOf("piped\n"), { stdinIsPiped: true }), "Summarize\n\n<stdin>\npiped\n</stdin>");
  assert.equal(await resolveExecPrompt(["-"], stdinOf("whole prompt\n")), "whole prompt\n");
  await assert.rejects(resolveExecPrompt(["a", "b"], stdinOf("")), /exec takes one prompt/u);
  await assert.rejects(resolveExecPrompt(["-", "-"], stdinOf("")), /exec takes one prompt/u);
  assert.equal(isPipedStdin(stdinOf("")), false);
});

test("exec reads piped standard input as extra input of the prompt argument, but never waits on an open terminal or socket", { timeout: 180_000 }, async () => {
  await withCli([{ text: "Summary one." }, { text: "Summary two." }, { text: "Summary three." }, { text: "Summary four." }], async ({ env, workspace, model }) => {
    // A real shell pipe (a FIFO): read as extra input.
    const piped = spawn("/bin/sh", ["-c", `printf 'DATA-LINE-1\\nDATA-LINE-2\\n' | "${process.execPath}" "${CLI_BUNDLE}" exec --cwd "${workspace}" "Summarize this"`], { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
    let pipedErr = "";
    piped.stderr.on("data", (chunk: Buffer) => (pipedErr += chunk.toString()));
    const [pipedCode] = (await once(piped, "exit")) as [number | null];
    assert.equal(pipedCode, 0, pipedErr);
    assert.match(sent(model), /Summarize this\\n\\n<stdin>\\nDATA-LINE-1\\nDATA-LINE-2\\n<\/stdin>/u);

    // An explicit second `-` reads standard input whatever it is.
    const explicit = await runCli(["exec", "--cwd", workspace, "Explain", "-"], { env, cwd: workspace, stdin: "EXPLICIT-INPUT\n" });
    assert.equal(explicit.code, 0, explicit.stderr);
    assert.match(sent(model), /Explain\\n\\n<stdin>\\nEXPLICIT-INPUT\\n<\/stdin>/u);

    // Standard input is a socket that the parent leaves open and never writes: the run does not wait for it.
    const open = spawn(process.execPath, [CLI_BUNDLE, "exec", "--cwd", workspace, "No input expected"], { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"] });
    const finished = once(open, "exit");
    const timer = setTimeout(() => open.kill("SIGKILL"), 60_000);
    const [openCode] = (await finished) as [number | null];
    clearTimeout(timer);
    assert.equal(openCode, 0, "the run finished although standard input stayed open");
    assert.doesNotMatch(sent(model).split("No input expected").at(-1)!.slice(0, 200), /<stdin>/u);
  });
});

// ---- row 1926: exec --fork -----------------------------------------------------------------------

test("exec --fork runs in a copy of a stored session and leaves the source session unchanged", { timeout: 240_000 }, async () => {
  await withCli([{ text: "Answer to the first question." }, { text: "Answer in the fork." }, { text: "Answer in the original." }], async ({ env, workspace, model }) => {
    const first = await runCli(["exec", "--cwd", workspace, "--json", "First question about bananas"], { env, cwd: workspace });
    assert.equal(first.code, 0, first.stderr);
    const sourceId = lines(first.stdout).at(-1)!.sessionId as string;
    assert.match(sourceId, /^sess_/u);

    const forked = await runCli(["exec", "--cwd", workspace, "--json", "--fork", sourceId, "Second question in a fork"], { env, cwd: workspace });
    assert.equal(forked.code, 0, forked.stderr);
    const forkId = lines(forked.stdout).at(-1)!.sessionId as string;
    assert.notEqual(forkId, sourceId, "the run is in a new session");
    const forkRequest = JSON.stringify(model.turnRequests[1]!.messages);
    assert.match(forkRequest, /First question about bananas/u, "the fork starts with the source conversation");
    assert.match(forkRequest, /Answer to the first question/u);
    assert.match(forkRequest, /Second question in a fork/u);

    // The source was not changed: resuming it does not know the fork's question.
    const resumed = await runCli(["exec", "--cwd", workspace, "--json", "--resume", sourceId, "Third question in the original"], { env, cwd: workspace });
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(lines(resumed.stdout).at(-1)!.sessionId, sourceId);
    const resumedRequest = JSON.stringify(model.turnRequests[2]!.messages);
    assert.match(resumedRequest, /First question about bananas/u);
    assert.doesNotMatch(resumedRequest, /Second question in a fork/u, "nothing from the fork reached the source");
    assert.doesNotMatch(resumedRequest, /Answer in the fork/u);

    // The fork continues as a session of its own.
    model.script.push({ text: "Fork again." });
    const again = await runCli(["exec", "--cwd", workspace, "--json", "--resume", forkId, "Back in the fork"], { env, cwd: workspace });
    assert.equal(again.code, 0, again.stderr);
    const againRequest = JSON.stringify(model.turnRequests.at(-1)!.messages);
    assert.match(againRequest, /Second question in a fork/u);
    assert.doesNotMatch(againRequest, /Third question in the original/u);
  });
});

test("exec --fork is refused with --resume, --continue, --model or an unknown session, and is exec-only", { timeout: 120_000 }, async () => {
  await withCli([{ text: "Seed answer." }], async ({ env, workspace }) => {
    const seed = await runCli(["exec", "--cwd", workspace, "--json", "Seed"], { env, cwd: workspace });
    const id = lines(seed.stdout).at(-1)!.sessionId as string;
    const both = await runCli(["exec", "--cwd", workspace, "--fork", id, "--resume", id, "x"], { env, cwd: workspace });
    assert.equal(both.code, 1);
    assert.match(both.stderr, /--fork cannot be combined with --resume or --continue/u);
    const continued = await runCli(["exec", "--cwd", workspace, "--fork", id, "--continue", "x"], { env, cwd: workspace });
    assert.match(continued.stderr, /--fork cannot be combined/u);
    const modelChoice = await runCli(["exec", "--cwd", workspace, "--fork", id, "--model", "fixture/fixture-model", "x"], { env, cwd: workspace });
    assert.match(modelChoice.stderr, /--fork keeps the source session's model/u);
    const unknown = await runCli(["exec", "--cwd", workspace, "--fork", "sess_does_not_exist", "x"], { env, cwd: workspace });
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /Error:/u);
    const scoped = parseGlobalArgs(["tui", "--fork", "sess_a"]);
    assert.equal(headlessFlagScopeError(scoped.values, "tui"), "--fork can only be used with exec.");
  });
});

// ---- row 1863: verbatim prompts ------------------------------------------------------------------

test("--verbatim delivers the prompt as written: no slash-command dispatch, no ! or @ expansion, no attachments", { timeout: 240_000 }, async () => {
  await withCli([{ text: "one" }, { text: "two" }, { text: "three" }, { text: "four" }, { text: "five" }], async ({ env, home, workspace, model }) => {
    await mkdir(join(home, ".orvlet", "commands"), { recursive: true });
    await writeFile(join(home, ".orvlet", "commands", "shout.md"), "---\ndescription: Shouts\n---\nSHOUT-TEMPLATE-EXPANDED $ARGUMENTS\n");
    await mkdir(join(workspace, ".orvlet", "rules"), { recursive: true });
    await writeFile(join(workspace, ".orvlet", "rules", "demo.md"), "RULE-BODY-MARKER\n");

    // Control: without the flag the command expands and the rule is read.
    const plain = await runCli(["exec", "--cwd", workspace, "/shout alpha"], { env, cwd: workspace });
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(sent(model), /SHOUT-TEMPLATE-EXPANDED alpha/u);
    const ruled = await runCli(["exec", "--cwd", workspace, "Follow @rule:demo please"], { env, cwd: workspace });
    assert.equal(ruled.code, 0, ruled.stderr);
    assert.match(sent(model), /RULE-BODY-MARKER/u);

    const before = model.turnRequests.length;
    const slash = await runCli(["exec", "--cwd", workspace, "--verbatim", "/shout beta"], { env, cwd: workspace });
    assert.equal(slash.code, 0, slash.stderr);
    const afterSlash = JSON.stringify(model.turnRequests.slice(before).map((request) => request.messages));
    assert.match(afterSlash, /\/shout beta/u);
    assert.doesNotMatch(afterSlash, /SHOUT-TEMPLATE-EXPANDED beta/u);
    const mark = model.turnRequests.length;
    const rule = await runCli(["-p", "Follow @rule:demo please", "--verbatim", "--cwd", workspace], { env, cwd: workspace });
    assert.equal(rule.code, 0, rule.stderr);
    const afterRule = JSON.stringify(model.turnRequests.slice(mark).map((request) => request.messages));
    assert.match(afterRule, /Follow @rule:demo please/u);
    assert.doesNotMatch(afterRule, /RULE-BODY-MARKER/u, "the rule file was not read in");
    // A built-in slash command is text too: it does not print help or start anything.
    const helpText = await runCli(["exec", "--cwd", workspace, "--verbatim", "/help"], { env, cwd: workspace });
    assert.equal(helpText.code, 0, helpText.stderr);
    assert.doesNotMatch(helpText.stdout, /Slash commands|Available commands/u);

    const attach = await runCli(["exec", "--cwd", workspace, "--verbatim", "--attach", join(workspace, "x.txt"), "hello"], { env, cwd: workspace });
    assert.equal(attach.code, 1);
    assert.match(attach.stderr, /--verbatim .* cannot be combined with --attach/u);
    const schema = await runCli(["exec", "--cwd", workspace, "--verbatim", "--output-schema", "s.json", "hello"], { env, cwd: workspace });
    assert.match(schema.stderr, /--verbatim cannot be combined with --output-schema/u);
    const scoped = parseGlobalArgs(["tui", "--verbatim"]);
    assert.equal(headlessFlagScopeError(scoped.values, "tui"), "--verbatim can only be used with exec or --prompt.");
  });
});
