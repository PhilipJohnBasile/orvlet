// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/instruction-trim-row1937.test.ts
// specs/instruction-audit.md "Trimming proposals" (row 1937): `orvlet instructions trim` proposes
// removing content the agent can derive from the project (directory listings, file maps, library
// lists), shows each edit as a diff, and edits a file only after approval.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { applyTrims, proposeTrims, type RepoProbe } from "../src/instruction-audit/trim.ts";
import { runLightCommand } from "../src/light-commands.ts";

const probe = (names: string[], deps: string[] = []): RepoProbe => ({
  hasName: (name) => names.includes(name),
  hasPath: (path) => names.includes(path.split("/").pop() ?? path),
  dependencies: new Set(deps),
});

const INSTRUCTIONS = [
  "# Project",
  "",
  "Run `pnpm test` before you push.",
  "",
  "## Project structure",
  "",
  "```",
  "├── src/",
  "│   ├── app.ts",
  "│   └── util.ts",
  "└── tests/",
  "```",
  "",
  "## Notes",
  "",
  "- `src/app.ts` - the entry point",
  "- `src/util.ts` - helpers",
  "- `tests/` - unit tests",
  "",
  "Tech stack: react, zod, vitest, typescript",
  "",
  "Never commit secrets.",
].join("\n");

test("derivable content is proposed with its lines; instructions the agent cannot derive are kept", () => {
  const proposals = proposeTrims(INSTRUCTIONS, probe(["src", "app.ts", "util.ts", "tests"], ["react", "zod", "vitest", "typescript"]));
  assert.deepEqual(proposals.map((p) => [p.kind, p.startLine, p.endLine]), [
    ["directory-tree", 5, 13],
    ["file-map", 16, 19],
    ["dependency-list", 20, 21],
  ]);
  assert.match(proposals[0]!.reason, /4 of 4 entries exist/u);
  const trimmed = applyTrims(INSTRUCTIONS, proposals);
  assert.match(trimmed, /Run `pnpm test` before you push\./u);
  assert.match(trimmed, /Never commit secrets\./u);
  assert.doesNotMatch(trimmed, /Project structure|├──|the entry point|Tech stack/u, "the tree, its heading, the map and the list are gone");
  assert.match(trimmed, /## Notes/u, "a heading with other content stays");
});

test("a listing that does not match the project is not proposed", () => {
  assert.deepEqual(proposeTrims(INSTRUCTIONS, probe([])), []);
  assert.deepEqual(proposeTrims("Tech stack: react, zod", probe([], ["react", "zod"])), [], "fewer than three libraries");
  assert.deepEqual(proposeTrims("- `a/b` - one\n- `c/d` - two", probe(["b", "d"])), [], "fewer than three paths");
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-instruction-trim-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "tests"), { recursive: true });
  for (const file of ["src/app.ts", "src/util.ts"]) await writeFile(join(root, file), "export {};\n");
  await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: { react: "1", zod: "1" }, devDependencies: { vitest: "1", typescript: "1" } }));
  await writeFile(join(root, "AGENTS.md"), INSTRUCTIONS);
  return root;
}

function stream() {
  const value = new PassThrough();
  let text = "";
  value.on("data", (chunk) => {
    text += chunk.toString();
  });
  return { value, text: () => text };
}

const context = (root: string, stdin: PassThrough, stdout = stream(), stderr = stream()) => ({
  stdin,
  stdout: stdout.value,
  stderr: stderr.value,
  env: {},
  cwd: () => root,
  version: "fixture",
});

test("trim shows the diff and changes nothing by default", async (t) => {
  const root = await fixture(t);
  const stdout = stream();
  const code = await runLightCommand({ ...context(root, new PassThrough(), stdout), argv: ["instructions", "trim"] });
  assert.equal(code, 2);
  assert.match(stdout.text(), /^--- AGENTS\.md\n\+\+\+ AGENTS\.md \(proposed\)\n@@ lines 5-13: A directory listing/mu);
  assert.match(stdout.text(), /^-├── src\/$/mu);
  assert.match(stdout.text(), /Nothing was changed\. Run with --apply/u);
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), INSTRUCTIONS);
});

test("--apply edits the file only after the user approves it", async (t) => {
  const root = await fixture(t);
  const refused = new PassThrough();
  const noOut = stream();
  const pendingNo = runLightCommand({ ...context(root, refused, noOut), argv: ["instructions", "trim", "--apply"] });
  refused.write("n\n");
  assert.equal(await pendingNo, 2);
  assert.match(noOut.text(), /Apply these edits to AGENTS\.md\? \[y\/N\] /u);
  assert.match(noOut.text(), /Left AGENTS\.md unchanged\./u);
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), INSTRUCTIONS, "a no changes nothing");

  const approved = new PassThrough();
  const yesOut = stream();
  const pendingYes = runLightCommand({ ...context(root, approved, yesOut), argv: ["instructions", "trim", "--apply"] });
  approved.write("y\n");
  assert.equal(await pendingYes, 0);
  assert.match(yesOut.text(), /Edited AGENTS\.md\./u);
  const edited = await readFile(join(root, "AGENTS.md"), "utf8");
  assert.match(edited, /Never commit secrets\./u);
  assert.doesNotMatch(edited, /├──|Tech stack/u);
  // The same project has nothing left to trim.
  const again = stream();
  assert.equal(await runLightCommand({ ...context(root, new PassThrough(), again), argv: ["instructions", "trim"] }), 0);
  assert.match(again.text(), /Nothing to trim/u);
});

test("a file that changed after it was read is left alone, and bad flags are refused", async (t) => {
  const root = await fixture(t);
  const stdin = new PassThrough();
  const stdout = stream();
  const pending = runLightCommand({ ...context(root, stdin, stdout), argv: ["instructions", "trim", "--apply"] });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await writeFile(join(root, "AGENTS.md"), `${INSTRUCTIONS}\nAdded by someone else.\n`);
  stdin.write("y\n");
  assert.equal(await pending, 2);
  assert.match(stdout.text(), /changed since it was read; it was left unchanged/u);
  assert.match(await readFile(join(root, "AGENTS.md"), "utf8"), /Added by someone else\./u);
  for (const argv of [["instructions", "trim", "--fix"], ["instructions", "trim", "--yes"], ["instructions", "trim", "--json", "--apply"]]) {
    assert.equal(await runLightCommand({ ...context(root, new PassThrough()), argv }), 1, argv.join(" "));
  }
});

test("the real CLI entrypoint proposes and applies with --apply --yes in a disposable project", async (t) => {
  const root = await fixture(t);
  const home = await mkdtemp(join(tmpdir(), "orvlet-instruction-trim-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const run = (...args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, ["--import", import.meta.resolve("tsx"), main, "instructions", "trim", ...args], {
        cwd: root, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data") }, timeout: 30_000, maxBuffer: 1024 * 1024,
      }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }));
    });
  const proposed = await run("--json");
  assert.equal(proposed.code, 2, proposed.stderr);
  assert.deepEqual(JSON.parse(proposed.stdout).files[0].proposals.map((p: { kind: string }) => p.kind), ["directory-tree", "file-map", "dependency-list"]);
  const applied = await run("--apply", "--yes");
  assert.equal(applied.code, 0, applied.stderr);
  assert.doesNotMatch(await readFile(join(root, "AGENTS.md"), "utf8"), /├──/u);
});
