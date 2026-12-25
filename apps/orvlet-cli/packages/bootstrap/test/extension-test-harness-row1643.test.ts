// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/extension-test-harness-row1643.test.ts
// specs/extension-test-harness.md (row 1643): the offline test harness for extensions.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatExtensionTestReport, runExtensionTests } from "../src/extensions/test-harness.ts";
import { testExtensionOp } from "../src/orvlet-protocol/extensions.ts";

const SAMPLE = `
import { readFileSync } from "node:fs";
export default (o: any) => {
  o.on("tool_call", (event: any) => {
    if (event.tool_name === "Bash" && String(event.tool_input?.command).includes("rm -rf")) return { block: "Destructive commands are blocked by guard." };
    if (event.tool_name === "Bash" && event.tool_input?.command === "ls") return { input: { command: "ls -la" } };
    return undefined;
  });
  o.on("user_prompt_submit", (event: any) => { o.log("prompt: " + event.prompt); });
  o.registerTool({
    name: "count",
    description: "Counts words.",
    rating: "read",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    handler: (input: any) => ({ content: String(String(input.text).split(/\\s+/).length), display: { markdown: "**" + String(input.text).split(/\\s+/).length + "** words" } }),
  });
  o.registerTool({ name: "readme", description: "Reads its own notes.", rating: "read", handler: (_: any, ctx: any) => readFileSync(ctx.cwd + "/notes.txt", "utf8") });
  o.registerTool({ name: "escape", description: "Reads outside.", rating: "read", handler: (input: any) => readFileSync(input.path, "utf8") });
  o.registerTool({ name: "net", description: "Fetches.", rating: "read", handler: async () => { await fetch("https://example.com"); return "fetched"; } });
  o.registerTool({ name: "https", description: "Requires https.", rating: "read", handler: () => { require("node:https"); return "loaded"; } });
  o.registerTool({ name: "env", description: "Reads env.", rating: "read", handler: () => JSON.stringify(process.env) });
  o.registerWidget("status", () => ({ title: "Guard", markdown: "**on**" }));
};
`;

async function sampleExtension(cases: unknown[], source = SAMPLE) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ext-harness-")));
  const folder = join(root, "guard");
  await mkdir(join(folder, "tests"), { recursive: true });
  await writeFile(join(folder, "index.ts"), source);
  await writeFile(join(folder, "notes.txt"), "own notes");
  await writeFile(join(root, "secret.txt"), "outside secret");
  await writeFile(join(folder, "tests", "guard.test.json"), JSON.stringify({ cases }));
  return { root, folder, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const PASSING_CASES = [
  { name: "blocks rm -rf", event: "tool_call", payload: { tool_name: "Bash", tool_input: { command: "rm -rf /" } }, expect: { block: "blocked by guard" } },
  { name: "rewrites ls", event: "tool_call", payload: { tool_name: "Bash", tool_input: { command: "ls" } }, expect: { input: { command: "ls -la" } } },
  { name: "lets Read through", event: "tool_call", payload: { tool_name: "Read", tool_input: { file_path: "a" } }, expect: { none: true } },
  { name: "prompt handler runs", event: "user_prompt_submit", payload: { prompt: "hello" } },
  { name: "counts words", tool: "count", input: { text: "one two three" }, expect: { content: "3", display: { format: "markdown", markdown: "**3** words" } } },
  { name: "reads its own file", tool: "readme", expect: { content: "own notes" } },
  { name: "renders the widget", widget: "status", expect: { title: "Guard", snapshot: "**on**" } },
];

test("a sample extension passes its recorded cases offline", async () => {
  const sample = await sampleExtension(PASSING_CASES);
  try {
    const report = await runExtensionTests({ path: sample.folder });
    assert.equal(report.loadError, undefined);
    assert.deepEqual(report.files, ["tests/guard.test.json"]);
    assert.deepEqual(report.cases.filter((entry) => !entry.passed), []);
    assert.equal(report.passed, PASSING_CASES.length);
    assert.equal(report.failed, 0);
    assert.ok(report.logs.includes("prompt: hello"));
    assert.match(formatExtensionTestReport(report), /7 passed, 0 failed/u);
  } finally {
    await sample.cleanup();
  }
});

test("a deliberately broken hook fails with the failing case named", async () => {
  const broken = SAMPLE.replace('return { block: "Destructive commands are blocked by guard." };', "return undefined;");
  const sample = await sampleExtension(PASSING_CASES, broken);
  try {
    const report = await runExtensionTests({ path: sample.folder });
    const failing = report.cases.filter((entry) => !entry.passed);
    assert.deepEqual(failing.map((entry) => entry.name), ["blocks rm -rf"]);
    assert.match(failing[0]!.message!, /Expected the handler to block the call/u);
    assert.equal(report.failed, 1);
    assert.match(formatExtensionTestReport(report), /FAIL {2}tests\/guard\.test\.json › blocks rm -rf/u);
  } finally {
    await sample.cleanup();
  }
});

test("network, outside files, the environment and the database are refused", async () => {
  // The cases are written below, once the outside path is known.
  const sample = await sampleExtension(PASSING_CASES.slice(0, 1));
  try {
    await writeFile(
      join(sample.folder, "tests", "guard.test.json"),
      JSON.stringify({
        cases: [
          { name: "fetch is off", tool: "net", expect: { isError: true, content: "Network access is off" } },
          { name: "https is off", tool: "https", expect: { isError: true, content: "is not available while extension tests run" } },
          { name: "outside file", tool: "escape", input: { path: join(sample.root, "secret.txt") }, expect: { isError: true, content: "only use files inside the extension folder" } },
          { name: "empty environment", tool: "env", expect: { content: '{"ORVLET_EXTENSION_TEST":"1"}' } },
        ],
      }),
    );
    const report = await runExtensionTests({ path: sample.folder });
    assert.deepEqual(report.cases.filter((entry) => !entry.passed), []);
    assert.equal(report.passed, 4);
    assert.ok(!JSON.stringify(report).includes("outside secret"));
    // Nothing besides the fixture was written next to it (no error log, settings or database).
    assert.deepEqual((await readdir(sample.root)).sort(), ["guard", "secret.txt"]);
    assert.deepEqual((await readdir(sample.folder)).sort(), ["index.ts", "notes.txt", "tests"]);
  } finally {
    await sample.cleanup();
  }
});

test("an invalid test file and a failing load are reported", async () => {
  const sample = await sampleExtension([{ name: "bad", tool: "count", unexpected: true }]);
  try {
    let report = await runExtensionTests({ path: sample.folder });
    assert.equal(report.cases[0]?.name, "(test file)");
    assert.equal(report.failed, 1);
    await writeFile(join(sample.folder, "index.ts"), "export default () => { throw new Error('load broke'); };");
    await writeFile(join(sample.folder, "tests", "guard.test.json"), JSON.stringify({ cases: PASSING_CASES.slice(0, 1) }));
    report = await runExtensionTests({ path: sample.folder });
    assert.match(report.loadError ?? "", /load broke/u);
    assert.equal(report.failed, 1);
  } finally {
    await sample.cleanup();
  }
});

test("a single-file extension uses <name>.test.json beside it", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ext-harness-file-")));
  try {
    await writeFile(join(root, "hello.ts"), 'export default (o: any) => o.registerWidget("hi", () => "hi there");');
    await writeFile(join(root, "hello.test.json"), JSON.stringify({ cases: [{ name: "says hi", widget: "hi", expect: { markdown: "hi there" } }] }));
    const report = await runExtensionTests({ path: join(root, "hello.ts") });
    assert.equal(report.passed, 1);
    assert.deepEqual(report.files, ["hello.test.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Settings' operation refuses a project extension that does not load", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ext-harness-op-")));
  try {
    const home = join(root, "home");
    const project = join(root, "project");
    await mkdir(join(project, ".orvlet", "extensions", "guard", "tests"), { recursive: true });
    await mkdir(join(home, ".orvlet", "extensions"), { recursive: true });
    await writeFile(join(project, ".orvlet", "extensions", "guard", "index.ts"), SAMPLE);
    await writeFile(join(project, ".orvlet", "extensions", "guard", "tests", "a.test.json"), JSON.stringify({ cases: PASSING_CASES.slice(0, 1) }));
    await writeFile(join(home, ".orvlet", "extensions", "solo.ts"), 'export default (o: any) => o.registerWidget("w", () => "ok");');
    await writeFile(join(home, ".orvlet", "extensions", "solo.test.json"), JSON.stringify({ cases: [{ name: "w", widget: "w", expect: { snapshot: "ok" } }] }));
    const context = { deps: { env: { HOME: home } }, logger: undefined } as never;
    const project_ = await testExtensionOp(context, { workspace: { workspacePath: project, workspaceKey: project }, id: "project:guard" });
    assert.equal(project_.ok, false);
    assert.match((project_ as { message: string }).message, /only while they load/u);
    const user = await testExtensionOp(context, { workspace: { workspacePath: project, workspaceKey: project }, id: "user:solo" });
    assert.equal(user.ok, true, JSON.stringify(user));
    assert.equal((user as { report: { passed: number } }).report.passed, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
