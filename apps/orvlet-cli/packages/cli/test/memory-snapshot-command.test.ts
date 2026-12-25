// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/memory-snapshot-command.test.ts
// `orvlet memory …` (specs/memory-snapshots.md) and `orvlet transcript audit` (specs/transcript-failure-audit.md):
// light-command routing, argument errors, and spawned real CLI runs in a disposable HOME.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runLightCommand } from "../src/light-commands.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-memory-snapshot-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function stream() {
  const value = new PassThrough();
  let text = "";
  value.on("data", (chunk) => { text += chunk.toString(); });
  return { value, text: () => text };
}

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

function cli(args: string[], cwd: string, home: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--import", import.meta.resolve("tsx"), main, ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_DATA_HOME: join(home, "data"),
        NODE_COMPILE_CACHE: join(home, ".compile-cache"),
      },
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }));
  });
}

test("memory and transcript are light commands with usage errors", async () => {
  assert.equal(isLightCommandInvocation(["memory", "export"]), true);
  assert.equal(isLightCommandInvocation(["transcript", "audit", "x.jsonl"]), true);
  for (const argv of [["memory"], ["memory", "export"], ["memory", "verify"], ["memory", "frobnicate"], ["memory", "export", "--out"], ["transcript"], ["transcript", "audit"], ["transcript", "audit", "a", "b"]]) {
    const out = stream();
    const err = stream();
    const code = await runLightCommand({ argv, stdin: new PassThrough(), stdout: out.value, stderr: err.value, env: {}, cwd: () => tmpdir(), version: "test" });
    assert.equal(code, 1, argv.join(" "));
    assert.match(err.text(), /Usage/u, argv.join(" "));
  }
  const help = stream();
  assert.equal(await runLightCommand({ argv: ["memory", "--help"], stdin: new PassThrough(), stdout: help.value, stderr: stream().value, env: {}, cwd: () => tmpdir(), version: "test" }), 0);
  assert.match(help.text(), /orvlet memory export --out/u);
});

test("real CLI exports, verifies, imports with downgraded provenance and undoes, in a disposable HOME", async (t) => {
  // The child's cwd is the real path (macOS /var is /private/var); memory folders hash that path.
  const base = await realpath(await fixture(t));
  const home = join(base, "home");
  const source = join(base, "source-project");
  const target = join(base, "target-project");
  await mkdir(home, { recursive: true });
  await mkdir(source, { recursive: true });
  await mkdir(target, { recursive: true });
  // Seed the source project's memory folder at the path a local task in that directory uses.
  const { resolveProjectMemoryRoot } = await import("../../core/src/memory/project-root.ts");
  const cliRoot = join(home, ".orvlet", "cli");
  const sourceMemory = resolveProjectMemoryRoot({ cliStorageRoot: cliRoot, workspacePath: source });
  await mkdir(sourceMemory, { recursive: true });
  await writeFile(join(sourceMemory, "deploy-steps.md"), "---\nname: deploy-steps\ndescription: How this project deploys\nmetadata:\n  type: project\n  layer: pinned\n  pinnedBy: user\n---\n\nRun ./deploy.sh staging first.\n");
  await writeFile(join(sourceMemory, "MEMORY.md"), "- [Deploy steps](deploy-steps.md) — How this project deploys\n");

  const snapshotPath = join(base, "memories.json");
  const exported = await cli(["memory", "export", "--out", snapshotPath], source, home);
  assert.equal(exported.code, 0, exported.stderr);
  assert.match(exported.stdout, /Exported 1 memories and 0 archived memories/u);
  assert.equal(exported.stdout.includes(JSON.stringify(sourceMemory)), true, `exports from the task's folder: ${exported.stdout}`);
  assert.equal((await stat(snapshotPath)).mode & 0o777, 0o600);
  const again = await cli(["memory", "export", "--out", snapshotPath], source, home);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already exists/u);

  const verified = await cli(["memory", "verify", snapshotPath, "--json"], base, home);
  assert.equal(verified.code, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).valid, true);

  const tampered = join(base, "tampered.json");
  await writeFile(tampered, (await readFile(snapshotPath, "utf8")).replace("staging first", "production first"));
  const bad = await cli(["memory", "import", tampered], target, home);
  assert.equal(bad.code, 2);
  assert.match(bad.stdout, /Does not verify; nothing was imported/u);

  const dry = await cli(["memory", "import", snapshotPath, "--dry-run"], target, home);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /Would import 1 of 1/u);
  const targetMemory = resolveProjectMemoryRoot({ cliStorageRoot: cliRoot, workspacePath: target });
  await assert.rejects(stat(join(targetMemory, "deploy-steps.md")));

  const imported = await cli(["memory", "import", snapshotPath, "--json"], target, home);
  assert.equal(imported.code, 0, imported.stderr);
  const result = JSON.parse(imported.stdout);
  assert.equal(result.memoryFolder, targetMemory);
  assert.equal(result.imported, 1);
  assert.equal(result.items[0].claimedAuthor, "user");
  const written = await readFile(join(targetMemory, "deploy-steps.md"), "utf8");
  assert.match(written, /author: model/u);
  assert.doesNotMatch(written, /pinnedBy/u);
  assert.match(written, /importedFrom:/u);

  const conflict = await cli(["memory", "import", snapshotPath], target, home);
  assert.equal(conflict.code, 3);
  assert.match(conflict.stdout, /Kept active deploy-steps/u);

  const undone = await cli(["memory", "undo", result.changeId], target, home);
  assert.equal(undone.code, 0, undone.stderr);
  await assert.rejects(stat(join(targetMemory, "deploy-steps.md")));
  assert.match(await readFile(join(targetMemory, "archive", "deploy-steps.md"), "utf8"), /importedFrom:/u);
});

test("real CLI audits a transcript file", async (t) => {
  const base = await fixture(t);
  const home = join(base, "home");
  await mkdir(home, { recursive: true });
  const lines = [
    { type: "tool.updated", payload: { kind: "scheduled", toolCallId: "c1", toolName: "Edit", input: { file_path: "src/a.ts", old_string: "a", new_string: "b" } } },
    { type: "tool.updated", payload: { kind: "result", toolCallId: "c1", result: { isError: false } } },
    { type: "result", response: "Done. This should work now.\u001b[31m" },
  ];
  await writeFile(join(base, "run.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const text = await cli(["transcript", "audit", "run.jsonl"], base, home);
  assert.equal(text.code, 2, text.stderr);
  assert.match(text.stdout, /\[completion-without-check\]/u);
  assert.match(text.stdout, /\[hedged-completion\]/u);
  assert.equal(text.stdout.includes("\u001b"), false, "no terminal controls are echoed");
  const json = await cli(["transcript", "audit", "run.jsonl", "--json"], base, home);
  assert.equal(json.code, 2);
  const report = JSON.parse(json.stdout);
  assert.equal(report.version, 3);
  assert.match(report.sha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(report.findings.map((f: { rule: string }) => f.rule), ["completion-without-check", "hedged-completion", "unread-file-edit"]);
  await writeFile(join(base, "partial.jsonl"), `${JSON.stringify(lines[0])}\n`);
  assert.equal((await cli(["transcript", "audit", "partial.jsonl"], base, home)).code, 3);
  assert.equal((await cli(["transcript", "audit", "missing.jsonl"], base, home)).code, 1);
});
