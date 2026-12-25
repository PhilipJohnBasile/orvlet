// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/headless-exec.test.ts
// `orvlet exec` (specs/headless-cli.md): the built CLI against a scripted OpenAI-compatible model on
// 127.0.0.1, in an isolated home. Needs `node apps/orvlet-cli/packages/cli/scripts/build.mjs` first.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkFinalMessageAgainstSchema,
  stripSingleCodeFence,
} from "../src/headless-final-output.ts";
import { createHeadlessPermissionBroker } from "../src/headless-workflow.ts";
import { headlessFlagScopeError } from "../src/run-options.ts";
import { parseGlobalArgs } from "../src/arguments.ts";
import { createIsolatedHome, runCli, startFakeModel, type ModelStep } from "./headless-harness.ts";

const SCHEMA = {
  type: "object",
  properties: { status: { type: "string", enum: ["ok", "fail"] }, count: { type: "integer" } },
  required: ["status", "count"],
  additionalProperties: false,
};

async function withCli(
  script: ModelStep[],
  body: (context: Awaited<ReturnType<typeof createIsolatedHome>> & { model: Awaited<ReturnType<typeof startFakeModel>> }) => Promise<void>,
) {
  const model = await startFakeModel(script);
  const home = await createIsolatedHome(model.port);
  try {
    await body({ ...home, model });
  } finally {
    await model.close();
    await home.cleanup();
  }
}

test("schema check: fences, valid, invalid and non-JSON messages", () => {
  assert.equal(stripSingleCodeFence('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripSingleCodeFence(' {"a":1} '), '{"a":1}');
  assert.deepEqual(checkFinalMessageAgainstSchema('{"status":"ok","count":2}', SCHEMA), {
    ok: true,
    value: { status: "ok", count: 2 },
  });
  const wrong = checkFinalMessageAgainstSchema('{"status":"maybe"}', SCHEMA);
  assert.equal(wrong.ok, false);
  assert.ok(!wrong.ok && wrong.errors.length > 0);
  assert.deepEqual(checkFinalMessageAgainstSchema("not json", SCHEMA), {
    ok: false,
    errors: ["The final message is not valid JSON."],
  });
});

test("exec-only and review-only flags are refused elsewhere", () => {
  const scope = (argv: string[]) => {
    const parsed = parseGlobalArgs(argv);
    return headlessFlagScopeError(parsed.values, parsed.positionals[0] ?? "tui");
  };
  assert.match(scope(["-p", "hi", "--output-schema", "s.json"]) ?? "", /only be used with exec/u);
  assert.match(scope(["tui", "-o", "out.txt"]) ?? "", /only be used with exec/u);
  assert.match(scope(["exec", "--base", "main", "x"]) ?? "", /only be used with review/u);
  assert.match(scope(["exec", "-p", "x"]) ?? "", /cannot be combined with --prompt/u);
  assert.equal(scope(["exec", "--output-schema", "s.json", "-o", "o.txt", "x"]), undefined);
  assert.equal(scope(["review", "--staged"]), undefined);
});

test("exec reads the prompt from standard input and writes -o atomically", async () => {
  await withCli([{ text: "Answer from the fixture." }], async ({ env, workspace, model }) => {
    const result = await runCli(["exec", "--cwd", workspace, "-o", "last.txt", "-"], {
      env,
      cwd: workspace,
      stdin: "PROMPT-FROM-STDIN\n",
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "Answer from the fixture.\n");
    assert.equal(await readFile(join(workspace, "last.txt"), "utf8"), "Answer from the fixture.");
    // No temporary file is left next to it.
    assert.deepEqual((await readdir(workspace)).filter((name) => name.endsWith(".tmp")), []);
    const sent = JSON.stringify(model.turnRequests[0]?.messages ?? []);
    assert.match(sent, /PROMPT-FROM-STDIN/u);
  });
});

test("exec refuses an empty prompt and an unknown approval policy before any model request", async () => {
  await withCli([], async ({ env, workspace, model }) => {
    const empty = await runCli(["exec", "--cwd", workspace, "-"], { env, cwd: workspace, stdin: "   \n" });
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /exec needs a prompt/u);
    const policy = await runCli(["exec", "--cwd", workspace, "--approval-policy", "allow", "hi"], {
      env,
      cwd: workspace,
    });
    assert.equal(policy.code, 1);
    assert.match(policy.stderr, /Unsupported --approval-policy value: allow/u);
    assert.equal(model.turnRequests.length, 0);
  });
});

test("--output-schema: a matching answer exits 0 and the instruction reaches the model", async () => {
  await withCli([{ text: '```json\n{"status":"ok","count":3}\n```' }], async ({ env, workspace, model }) => {
    await writeFile(join(workspace, "schema.json"), JSON.stringify(SCHEMA));
    const result = await runCli(["exec", "--cwd", workspace, "--output-schema", "schema.json", "Count things"], {
      env,
      cwd: workspace,
    });
    assert.equal(result.code, 0, result.stderr);
    const sent = JSON.stringify(model.turnRequests[0]?.messages ?? []);
    assert.match(sent, /must be a single JSON value that matches the JSON Schema/u);
    assert.match(sent, /additionalProperties/u);
  });
});

test("--output-schema: a mismatch exits 3 and -o still holds the message", async () => {
  await withCli([{ text: '{"status":"maybe","count":1.5}' }], async ({ env, workspace }) => {
    await writeFile(join(workspace, "schema.json"), JSON.stringify(SCHEMA));
    const result = await runCli(
      ["exec", "--cwd", workspace, "--output-schema", "schema.json", "-o", "last.json", "Count things"],
      { env, cwd: workspace },
    );
    assert.equal(result.code, 3, result.stderr);
    assert.match(result.stderr, /does not match the output schema/u);
    assert.equal(await readFile(join(workspace, "last.json"), "utf8"), '{"status":"maybe","count":1.5}');
  });
});

test("--output-schema: an invalid schema file is refused before the run", async () => {
  await withCli([], async ({ env, workspace, model }) => {
    await writeFile(join(workspace, "bad.json"), "[1, 2");
    const invalid = await runCli(["exec", "--cwd", workspace, "--output-schema", "bad.json", "x"], {
      env,
      cwd: workspace,
    });
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /is not valid JSON/u);
    await writeFile(join(workspace, "array.json"), "[1, 2]");
    const array = await runCli(["exec", "--cwd", workspace, "--output-schema", "array.json", "x"], {
      env,
      cwd: workspace,
    });
    assert.equal(array.code, 1);
    assert.match(array.stderr, /must contain a JSON Schema object/u);
    assert.equal(model.turnRequests.length, 0);
  });
});

test("exec denies a tool call that would ask (default mode build): the file is not written", async () => {
  await withCli(
    [
      { toolCall: { name: "Write", arguments: { file_path: "PLACEHOLDER", content: "should not exist\n" } } },
      { text: "Could not write." },
    ],
    async ({ env, workspace, model }) => {
      const target = join(workspace, "denied.txt");
      (model.script[0] as { toolCall: { arguments: Record<string, unknown> } }).toolCall.arguments.file_path = target;
      const result = await runCli(["exec", "--cwd", workspace, "Write the file"], { env, cwd: workspace });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(existsSync(target), false);
      assert.equal(model.turnRequests.length, 2);
      const toolResult = JSON.stringify(model.turnRequests[1]?.messages ?? []);
      assert.match(toolResult, /denied|not allowed|permission/iu);
    },
  );
});

test("the same Write runs when the user explicitly chose --mode edit (the mode's rule, not an approval)", async () => {
  await withCli(
    [
      { toolCall: { name: "Write", arguments: { file_path: "PLACEHOLDER", content: "written\n" } } },
      { text: "Wrote it." },
    ],
    async ({ env, workspace, model }) => {
      const target = join(workspace, "allowed.txt");
      (model.script[0] as { toolCall: { arguments: Record<string, unknown> } }).toolCall.arguments.file_path = target;
      const result = await runCli(["exec", "--cwd", workspace, "--mode", "edit", "Write the file"], {
        env,
        cwd: workspace,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(await readFile(target, "utf8"), "written\n");
    },
  );
});

test("exec --json prints one JSON line per event and ends with a result line", async () => {
  await withCli([{ text: "Streamed answer." }], async ({ env, workspace }) => {
    const result = await runCli(["exec", "--cwd", workspace, "--json", "hello"], { env, cwd: workspace });
    assert.equal(result.code, 0, result.stderr);
    const lines = result.stdout.trim().split("\n").map((line) => JSON.parse(line) as { type?: string; response?: string });
    assert.ok(lines.length > 1);
    const last = lines.at(-1);
    assert.equal(last?.type, "result");
    assert.equal(last?.response, "Streamed answer.");
  });
});

test("-p --json and stream-json summaries keep the same projection fields", async () => {
  const keys = ["status", "turnCount", "totalTokenCount", "contextUsed", "contextWindow"];
  await withCli([{ text: "Summary answer." }, { text: "Summary answer." }], async ({ env, workspace }) => {
    const json = await runCli(["-p", "hello", "--cwd", workspace, "--json"], { env, cwd: workspace });
    assert.equal(json.code, 0, json.stderr);
    const summary = JSON.parse(json.stdout) as { response?: string; projection?: Record<string, unknown> };
    assert.equal(summary.response, "Summary answer.");
    assert.deepEqual(Object.keys(summary.projection ?? {}), keys);
    const streamed = await runCli(["-p", "hello", "--cwd", workspace, "--output-format", "stream-json"], {
      env,
      cwd: workspace,
    });
    assert.equal(streamed.code, 0, streamed.stderr);
    const last = JSON.parse(streamed.stdout.trim().split("\n").at(-1) ?? "{}") as {
      type?: string;
      projection?: Record<string, unknown>;
    };
    assert.equal(last.type, "result");
    assert.deepEqual(Object.keys(last.projection ?? {}), keys);
  });
});

test("the headless broker of -p denies CreateWorkflow and AmendWorkflow like every other ask", async () => {
  const broker = createHeadlessPermissionBroker();
  for (const toolName of ["CreateWorkflow", "AmendWorkflow", "Write"]) {
    const result = await broker.requestPermission({ toolName } as never, undefined as never);
    assert.equal(result.decision, "deny", toolName);
  }
});

test("orvlet -p denies a tool call that would ask by default (mode build): the file is not written", async () => {
  await withCli(
    [
      { toolCall: { name: "Write", arguments: { file_path: "PLACEHOLDER", content: "should not exist\n" } } },
      { text: "Could not write." },
    ],
    async ({ env, workspace, model }) => {
      const target = join(workspace, "denied.txt");
      (model.script[0] as { toolCall: { arguments: Record<string, unknown> } }).toolCall.arguments.file_path = target;
      const result = await runCli(["-p", "Write the file", "--cwd", workspace], { env, cwd: workspace });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(existsSync(target), false);
      assert.doesNotMatch(result.stderr, /Full access/u);
      const toolResult = JSON.stringify(model.turnRequests[1]?.messages ?? []);
      assert.match(toolResult, /denied|not allowed|permission/iu);
    },
  );
});

test("orvlet -p --mode yolo runs the Write only when given, and announces Full access", async () => {
  await withCli(
    [
      { toolCall: { name: "Write", arguments: { file_path: "PLACEHOLDER", content: "written\n" } } },
      { text: "Wrote it." },
    ],
    async ({ env, workspace, model }) => {
      const target = join(workspace, "allowed.txt");
      (model.script[0] as { toolCall: { arguments: Record<string, unknown> } }).toolCall.arguments.file_path = target;
      const result = await runCli(["-p", "Write the file", "--cwd", workspace, "--mode", "yolo"], {
        env,
        cwd: workspace,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /Full access: tools run without asking for this run\./u);
      assert.equal(await readFile(target, "utf8"), "written\n");
    },
  );
});

test("orvlet -p - reads the prompt from standard input", async () => {
  await withCli([{ text: "p answer" }], async ({ env, workspace, model }) => {
    const result = await runCli(["-p", "-", "--cwd", workspace], { env, cwd: workspace, stdin: "P-STDIN" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "p answer\n");
    assert.match(JSON.stringify(model.turnRequests[0]?.messages ?? []), /P-STDIN/u);
  });
});
