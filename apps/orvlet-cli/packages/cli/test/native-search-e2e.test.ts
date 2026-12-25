// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/native-search-e2e.test.ts
// In-process search (specs/in-process-search.md). Exercise the real filesystem adapter, CLI, and
// the agent in an isolated desktop resource layout without a workspace dependency.
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NodeFileSystemAdapter, setRipgrepWorkerFactoryForTests } from "../../adapters/src/fs/index.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { CLI_BUNDLE, REPO_ROOT, createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

async function fixture(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-native-search-")));
  await mkdir(join(root, "src", "parser"), { recursive: true });
  await mkdir(join(root, "build"), { recursive: true });
  // ripgrep honors .gitignore inside a Git repository.
  await mkdir(join(root, ".git"), { recursive: true });
  await writeFile(join(root, ".gitignore"), "build/\n");
  await writeFile(join(root, "src", "parser", "lexer.ts"), "export function tokenize(input: string) {\n  // TODO handle unicode\n  return input.split(' ');\n}\n");
  await writeFile(join(root, "src", "parser", "parser.ts"), "import { tokenize } from './lexer';\nexport const parse = (s: string) => tokenize(s); // TODO errors\n");
  await writeFile(join(root, "src", "notes.md"), "TODO write docs\n");
  await writeFile(join(root, "build", "bundle.js"), "// TODO generated\n");
  const old = new Date("2026-01-01T00:00:00Z");
  await utimes(join(root, "src", "notes.md"), old, old);
  return root;
}

test("Grep exercises the fallback worker on a real folder, from any working directory", async () => {
  const root = await fixture();
  const workers: unknown[] = [];
  // Observe (not replace) the worker: returning undefined lets the adapter create the real one.
  const restore = setRipgrepWorkerFactoryForTests(((data: unknown) => {
    workers.push(data);
    return undefined;
  }) as never);
  try {
    const ripgrep = new NodeFileSystemAdapter();
    const javascript = new NodeFileSystemAdapter({ textSearchEngine: "javascript" });
    const files = await ripgrep.searchText({ path: root, pattern: "TODO", outputMode: "files_with_matches" });
    assert.ok(workers.length >= 1, "the ripgrep worker ran");
    const names = files.files.map((file) => file.slice(root.length + 1)).sort();
    assert.deepEqual(names, ["src/notes.md", "src/parser/lexer.ts", "src/parser/parser.ts"], "build/ is ignored by .gitignore");

    const content = await ripgrep.searchText({
      path: root,
      pattern: "tokenize\\(",
      outputMode: "content",
      showLineNumbers: true,
      type: "ts",
      afterContext: 1,
    });
    const lines = content.entries.map((entry) => `${entry.path.slice(root.length + 1)}:${entry.lineNumber}:${entry.text}`);
    assert.ok(lines.includes("src/parser/lexer.ts:1:export function tokenize(input: string) {"), lines.join("\n"));
    assert.ok(lines.some((line) => line.startsWith("src/parser/lexer.ts:2:")), "one line of after-context");
    assert.ok(lines.includes("src/parser/parser.ts:2:export const parse = (s: string) => tokenize(s); // TODO errors"));

    const counts = await ripgrep.searchText({ path: root, pattern: "todo", ignoreCase: true, outputMode: "count" });
    const countByFile = new Map(counts.entries.map((entry) => [entry.path.slice(root.length + 1), entry.count]));
    assert.equal(countByFile.get("src/parser/lexer.ts"), 1);
    assert.equal(counts.entries.reduce((total, entry) => total + (entry.count ?? 0), 0), 3);

    // Where no ignore file applies, the fallback returns the same files (it does not read ignore files).
    const src = join(root, "src");
    const fromRipgrep = await ripgrep.searchText({ path: src, pattern: "TODO", outputMode: "files_with_matches" });
    const fallback = await javascript.searchText({ path: src, pattern: "TODO", outputMode: "files_with_matches" });
    assert.deepEqual(fallback.files.sort(), fromRipgrep.files.sort());

    // The worker still runs ripgrep when the process's working directory has no node_modules (a
    // user's workspace): it used to fall back to JavaScript there and then searched ignored files.
    const previousCwd = process.cwd();
    process.chdir(root);
    try {
      const workersBefore = workers.length;
      const fromWorkspace = await ripgrep.searchText({ path: root, pattern: "TODO", outputMode: "files_with_matches" });
      assert.ok(workers.length > workersBefore);
      assert.deepEqual(fromWorkspace.files.map((file) => file.slice(root.length + 1)).sort(), names);
    } finally {
      process.chdir(previousCwd);
    }

    // Glob walks in process, newest first.
    const glob = await ripgrep.searchFiles({ path: root, pattern: "**/*.{ts,md}" });
    const globbed = glob.files.map((file) => file.slice(root.length + 1));
    assert.deepEqual([...globbed].sort(), ["src/notes.md", "src/parser/lexer.ts", "src/parser/parser.ts"]);
    assert.equal(globbed.at(-1), "src/notes.md", "the oldest file comes last");
    await assert.rejects(ripgrep.searchFiles({ path: root, pattern: "  " }), /must not be empty/u);
  } finally {
    restore();
    await rm(root, { recursive: true, force: true });
  }
});

test("without Bash the built CLI offers Grep and Glob, and the model's calls search the folder", async () => {
  const model = await startFakeModel([
    { toolCall: { name: "Grep", arguments: { pattern: "TODO", output_mode: "files_with_matches" } } },
    { toolCall: { name: "Glob", arguments: { pattern: "src/**/*.ts" } } },
    { text: "Found them." },
  ]);
  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  const root = await fixture();
  try {
    const result = await runCli(["exec", "--cwd", root, "--disallowed-tools=Bash", "Find the TODOs"], {
      env: home.env,
      cwd: root,
    });
    assert.equal(result.code, 0, result.stderr);
    const offered = ((model.turnRequests[0]!.tools as Array<{ function?: { name?: string } }>) ?? []).map((tool) => tool.function?.name);
    assert.ok(offered.includes("Grep") && offered.includes("Glob"), offered.join(" "));
    assert.equal(offered.includes("Bash"), false);
    const toolText = (index: number) =>
      JSON.stringify(((model.turnRequests[index]!.messages ?? []) as Array<{ role: string; content?: unknown }>).filter((m) => m.role === "tool").at(-1));
    const grep = toolText(1);
    assert.match(grep, /lexer\.ts/u);
    assert.match(grep, /notes\.md/u);
    assert.doesNotMatch(grep, /bundle\.js/u, "ignored files are not searched");
    const glob = toolText(2);
    assert.match(glob, /parser\.ts/u);
    assert.doesNotMatch(glob, /notes\.md/u);
  } finally {
    await model.close();
    await home.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test("the staged desktop agent uses its own search path even in a workspace containing a decoy", async () => {
  const model = await startFakeModel([
    { toolCall: { name: "Grep", arguments: { pattern: "TODO", output_mode: "files_with_matches" } } },
    { text: "Done." },
  ]);
  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  const root = await fixture();
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-staged-agent-")));
  try {
    const resources = join(agentDir, "Orvlet.app/Contents/Resources");
    const script = join(resources, "orvlet/orvlet.cjs");
    await mkdir(join(resources, "orvlet"), { recursive: true });
    await copyFile(CLI_BUNDLE, script);
    const decoy = join(root, "packages/desktop/native/orvlet-search");
    await mkdir(decoy, { recursive: true });
    await writeFile(join(decoy, "orvlet-search"), '#!/bin/sh\necho decoy > "$0.called"\nexit 2\n', { mode: 0o755 });
    const useHelper = process.platform === "darwin" && process.arch === "arm64";
    const tools = join(resources, "tools/orvlet-search");
    if (useHelper) {
      // A successful result alone could also have come from the TypeScript fallback.
      await mkdir(tools, { recursive: true });
      await copyFile(join(REPO_ROOT, "packages/desktop/native/orvlet-search/orvlet-search"), join(tools, "real"));
      await writeFile(join(tools, "orvlet-search"),
        '#!/bin/sh\necho native >> "$0.called"\nexec "${0%/*}/real" "$@"\n', { mode: 0o755 });
    }
    const child = spawn(process.execPath, [script, "exec", "--cwd", root, "--disallowed-tools=Bash", "Find the TODOs"], {
      cwd: root,
      env: { ...home.env, ORVLET_RUNTIME_ENV: "production", ORVLET_RG_BINARY: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.resume();
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const [code] = (await once(child, "exit")) as [number | null];
    assert.equal(code, 0, stderr);
    const grep = JSON.stringify(((model.turnRequests[1]!.messages ?? []) as Array<{ role: string }>).filter((m) => m.role === "tool"));
    assert.match(grep, /lexer\.ts/u);
    assert.doesNotMatch(grep, /bundle\.js/u, "ignored files must stay out of the results");
    await assert.rejects(readFile(join(decoy, "orvlet-search.called")), { code: "ENOENT" });
    if (useHelper) assert.equal(await readFile(join(tools, "orvlet-search.called"), "utf8"), "native\n");
  } finally {
    await model.close();
    await home.cleanup();
    await rm(root, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  }
});
