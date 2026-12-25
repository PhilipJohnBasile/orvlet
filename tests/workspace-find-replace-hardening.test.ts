// Run with: pnpm exec tsx --test tests/workspace-find-replace-hardening.test.ts
// specs/find-in-files.md, "Safety" and "Bounds": the scan runs Git without the repository's
// programs, the user's expression runs in a worker with a time budget (a catastrophic pattern
// neither blocks the Host nor runs unbounded), symbolic links are never searched or written,
// the scan is bounded and cancellable, and the preview expands the replacement from the real match.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { after, before } from "node:test";
import type { WorkspaceFileEntry } from "../packages/shared/src/protocol.ts";
import {
  buildWorkspaceFindMatcher,
  applyWorkspaceReplace,
  findInText,
  previewWorkspaceReplacement,
  type WorkspaceFindResult,
} from "../packages/shared/src/workspaceFindReplace.ts";
import { createWorkspaceFindReplace, readPlainFile, type WorkspaceFindLimits } from "../packages/services/src/file/workspaceFindReplace.ts";
import { createWorkspaceTextFileEditor } from "../packages/services/src/file/workspaceTextFileEdit.ts";

let root: string;
let outside: string;
const CATASTROPHIC_LINE = `${"a".repeat(30)}!`;

/** Every path under the root (links included, as a file index might list them), without `.git`. */
async function listFiles(dir: string): Promise<WorkspaceFileEntry[]> {
  const entries: WorkspaceFileEntry[] = [];
  const walk = async (current: string) => {
    for (const dirent of await readdir(current, { withFileTypes: true })) {
      if (dirent.name === ".git") continue;
      const path = join(current, dirent.name);
      const isDirectory = dirent.isDirectory() || (dirent.isSymbolicLink() && (await stat(path).catch(() => null))?.isDirectory());
      if (dirent.isDirectory()) await walk(path);
      entries.push({ name: dirent.name, path, relativePath: relative(root, path).split("\\").join("/"), type: isDirectory ? "directory" : "file" });
      if (dirent.isSymbolicLink() && isDirectory) {
        for (const inner of await readdir(path)) {
          const innerPath = join(path, inner);
          entries.push({ name: inner, path: innerPath, relativePath: relative(root, innerPath).split("\\").join("/"), type: "file" });
        }
      }
    }
  };
  await walk(dir);
  return entries;
}

function service(limits: Partial<WorkspaceFindLimits> = {}) {
  return createWorkspaceFindReplace({ listFiles: (path) => listFiles(path), editor: createWorkspaceTextFileEditor(), limits });
}

async function find(
  findReplace: ReturnType<typeof service>,
  query: string,
  options: Partial<{ isRegex: boolean; caseSensitive: boolean; include: string; searchId: string }> = {},
) {
  return findReplace.find({ workspaceRoot: root, query, isRegex: false, caseSensitive: true, wholeWord: false, ...options });
}

function ok(result: WorkspaceFindResult) {
  assert.equal(result.status, "ok", JSON.stringify(result));
  return result as Extract<WorkspaceFindResult, { status: "ok" }>;
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orvlet-find-hard-"));
  outside = await mkdtemp(join(tmpdir(), "orvlet-find-outside-"));
  execFileSync("git", ["init", "-q", root]);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "a.ts"), "const oldName = 1;\nconst prefixedoldName = 2;\n");
  await writeFile(join(root, "src", "many.ts"), `${"hit ".repeat(250)}\n`);
  await writeFile(join(root, ".env.local"), "TOKEN=oldName-secret\n");
  await writeFile(join(outside, "elsewhere.ts"), "oldName outside the project\n");
  // Links: to a secret in the project, to a normal file, and to a folder outside the project.
  await symlink(join(root, ".env.local"), join(root, "notes.txt"));
  await symlink(join(root, "src", "a.ts"), join(root, "alias.ts"));
  await symlink(outside, join(root, "linked"));
  // A repository fsmonitor program: Git would run it on `ls-files --others`.
  const marker = join(outside, "fsmonitor-ran");
  const script = join(outside, "fsmonitor.sh");
  await writeFile(script, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
  await chmod(script, 0o755);
  execFileSync("git", ["-C", root, "config", "core.fsmonitor", script]);
});

after(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

test("the scan never runs the repository's fsmonitor program", async () => {
  const result = ok(await find(service(), "oldName"));
  assert.ok(result.files.some((file) => file.relativePath === "src/a.ts"));
  assert.equal(existsSync(join(outside, "fsmonitor-ran")), false, "core.fsmonitor did not run");
});

test("symbolic links are never searched, and a replace never writes through one", async () => {
  const findReplace = service();
  const result = ok(await find(findReplace, "oldName"));
  assert.deepEqual(result.files.map((file) => file.relativePath), ["src/a.ts"]);
  // notes.txt and alias.ts are links; linked/ is a link Git lists as one entry.
  assert.ok(result.skipped.symlink >= 2, `links skipped: ${JSON.stringify(result.skipped)}`);
  assert.ok(!JSON.stringify(result.files).includes("oldName-secret"), "the secret behind notes.txt was not read");
  const aliased = await findReplace.replace({
    workspaceRoot: root,
    query: "oldName",
    isRegex: false,
    caseSensitive: true,
    wholeWord: false,
    replacement: "newName",
    files: [
      { path: join(root, "alias.ts"), expectedSha256: result.files[0]!.version.sha256 },
      { path: join(root, "notes.txt"), expectedSha256: "x" },
      { path: join(root, "linked", "elsewhere.ts"), expectedSha256: "x" },
    ],
  });
  assert.equal(aliased.status, "ok");
  if (aliased.status !== "ok") return;
  assert.deepEqual(aliased.files.map((file) => file.status), ["refused", "refused", "refused"]);
  assert.equal(await readFile(join(root, "src", "a.ts"), "utf8"), "const oldName = 1;\nconst prefixedoldName = 2;\n");
  assert.equal(await readFile(join(root, ".env.local"), "utf8"), "TOKEN=oldName-secret\n");
  assert.equal(await readFile(join(outside, "elsewhere.ts"), "utf8"), "oldName outside the project\n");
});

test("a catastrophic expression is stopped by the time budget while the Host stays responsive", async () => {
  await writeFile(join(root, "src", "slow.txt"), `${CATASTROPHIC_LINE}\n`);
  try {
    const findReplace = service({ fileBudgetMs: 300 });
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 20);
    const startedAt = Date.now();
    const result = ok(await find(findReplace, "(a+)+$", { isRegex: true, include: "*.txt" }));
    clearInterval(timer);
    assert.equal(result.stopped, "slowExpression");
    assert.equal(result.slowFile, "src/slow.txt");
    assert.ok(Date.now() - startedAt < 10_000, "ended by the budget");
    assert.ok(ticks >= 5, `the event loop kept running (${ticks} ticks)`);

    const matcher = buildWorkspaceFindMatcher({ query: "(a+)+$", isRegex: true, caseSensitive: true, wholeWord: false });
    assert.ok(matcher.ok);
    const replaced = await findReplace.replace({
      workspaceRoot: root,
      query: "(a+)+$",
      isRegex: true,
      caseSensitive: true,
      wholeWord: false,
      replacement: "b",
      files: [{ path: join(root, "src", "slow.txt"), expectedSha256: (await import("node:crypto")).createHash("sha256").update(`${CATASTROPHIC_LINE}\n`).digest("hex") }],
    });
    assert.equal(replaced.status, "ok");
    if (replaced.status === "ok") {
      assert.equal(replaced.files[0]!.status, "refused");
      assert.match(replaced.files[0]!.message ?? "", /took too long/u);
    }
  } finally {
    await rm(join(root, "src", "slow.txt"), { force: true });
  }
});

test("the scan is bounded in files and a superseded search is cancelled for real", async () => {
  const bounded = ok(await find(service({ maxFiles: 1 }), "o"));
  assert.equal(bounded.stopped, "fileLimit");
  assert.ok(bounded.searchedFiles <= 1);

  await writeFile(join(root, "src", "slow.txt"), `${CATASTROPHIC_LINE}\n`);
  try {
    const findReplace = service({ fileBudgetMs: 60_000 });
    const startedAt = Date.now();
    const running = find(findReplace, "(a+)+$", { isRegex: true, include: "*.txt", searchId: "s1" });
    setTimeout(() => findReplace.cancelFind("s1"), 200);
    const result = await running;
    assert.equal(result.status, "cancelled");
    assert.ok(Date.now() - startedAt < 10_000, "the worker was stopped, not left running");
  } finally {
    await rm(join(root, "src", "slow.txt"), { force: true });
  }
});

test("counts include unlisted matches, and the preview is what Replace writes, lookarounds included", async () => {
  const many = ok(await find(service(), "hit", { include: "src/many.ts" }));
  const file = many.files[0]!;
  assert.equal(file.total, 250);
  assert.equal(file.matches.length, 200);
  assert.equal(file.truncated, true);
  assert.equal(many.matchTotal, 250);

  const lookbehind = ok(await find(service(), "(?<!prefixed)old(Name)", { isRegex: true, include: "src/a.ts" }));
  const matches = lookbehind.files[0]!.matches;
  assert.equal(matches.length, 1, "prefixedoldName does not match");
  const replacement = "renamed$1";
  const matcher = buildWorkspaceFindMatcher({ query: "(?<!prefixed)old(Name)", isRegex: true, caseSensitive: true, wholeWord: false });
  assert.ok(matcher.ok);
  const replaced = applyWorkspaceReplace("const oldName = 1;\nconst prefixedoldName = 2;\n", matcher.regex, replacement);
  assert.equal(replaced.text, "const renamedName = 1;\nconst prefixedoldName = 2;\n");
  assert.equal(previewWorkspaceReplacement(matches[0]!, replacement), "renamedName");
});

test("zero-length matches: Replace changes exactly what find lists", () => {
  const cases: Array<[string, string, string]> = [
    ["x*(?=y)", "xxy ay", "Zy ay"],
    ["\\b(?=foo)|bar", "foo bar", "foo Z"],
    ["a{0}(?=b)|c", "abc", "abZ"],
  ];
  for (const [query, line, expected] of cases) {
    const matcher = buildWorkspaceFindMatcher({ query, isRegex: true, caseSensitive: true, wholeWord: false });
    assert.ok(matcher.ok, query);
    const listed = findInText(line, matcher.regex, 100);
    const replaced = applyWorkspaceReplace(line, matcher.regex, "Z");
    assert.equal(replaced.text, expected, query);
    assert.equal(replaced.replacements, listed.total, `${query}: the count Replace reports is the count find lists`);
  }
});

test("the time limit bounds the whole search: a listing that never ends, and a slow file within it", async () => {
  const stuck = createWorkspaceFindReplace({ listFiles: () => new Promise(() => undefined), editor: createWorkspaceTextFileEditor(), limits: { maxMs: 300 } });
  let startedAt = Date.now();
  const listing = ok(await stuck.find({ workspaceRoot: root, query: "x", isRegex: false, caseSensitive: true, wholeWord: false }));
  assert.equal(listing.stopped, "timeLimit");
  assert.ok(Date.now() - startedAt < 3_000, "the listing wait is bounded");
  await writeFile(join(root, "src", "slow.txt"), `${CATASTROPHIC_LINE}\n`);
  try {
    startedAt = Date.now();
    const slow = ok(await find(service({ maxMs: 700, fileBudgetMs: 60_000 }), "(a+)+$", { isRegex: true, include: "*.txt" }));
    assert.equal(slow.stopped, "timeLimit", "the file's budget is what is left of the search's");
    assert.ok(Date.now() - startedAt < 5_000);
  } finally {
    await rm(join(root, "src", "slow.txt"), { force: true });
  }
});

test("a file is read without following a link, and a failed ignore listing is reported", async () => {
  assert.equal((await readPlainFile(join(root, "alias.ts"))).kind, "link");
  assert.equal((await readPlainFile(join(root, "src", "a.ts"))).kind, "ok");
  const savedPath = process.env.PATH;
  process.env.PATH = "/nonexistent-orvlet-test-path";
  try {
    const result = ok(await find(service(), "oldName"));
    assert.equal(result.gitIgnoreUnknown, true);
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(ok(await find(service(), "oldName")).gitIgnoreUnknown, undefined);
});

test("the listed-match cap is exact across files searched in parallel", async () => {
  const dir = join(root, "many");
  await mkdir(dir, { recursive: true });
  try {
    for (let index = 0; index < 12; index += 1) await writeFile(join(dir, `f${index}.txt`), `${"hit ".repeat(200)}\n`);
    const result = ok(await find(service(), "hit", { include: "many/*.txt" }));
    assert.equal(result.matchCount, 2_000);
    assert.equal(result.stopped, "matchLimit");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a FIFO in the project is skipped, never opened for reading", async () => {
  const fifo = join(root, "src", "pipe.txt");
  execFileSync("mkfifo", [fifo]);
  // Without Git (which never lists a FIFO) the FIFO is a candidate from the file index.
  const savedPath = process.env.PATH;
  process.env.PATH = "/nonexistent-orvlet-test-path";
  try {
    const startedAt = Date.now();
    const result = ok(await find(service(), "oldName", { include: "src/**" }));
    assert.equal(result.gitIgnoreUnknown, true, "the FIFO was a candidate");
    assert.ok(Date.now() - startedAt < 5_000, "the search did not hang on the FIFO");
    assert.ok(!result.files.some((file) => file.relativePath === "src/pipe.txt"));
    assert.notEqual((await readPlainFile(fifo)).kind, "ok", "the no-follow, non-blocking read refuses it too");
  } finally {
    process.env.PATH = savedPath;
    await rm(fifo, { force: true });
  }
});

test("the listing is cancelled at the deadline; a Git that does not answer in time stops the search", async () => {
  let listingCancelled = false;
  const slowListing = createWorkspaceFindReplace({
    listFiles: (_root, _identity, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          listingCancelled = true;
          reject(new Error("cancelled"));
        });
      }),
    editor: createWorkspaceTextFileEditor(),
    limits: { maxMs: 300 },
  });
  const listed = ok(await slowListing.find({ workspaceRoot: root, query: "x", isRegex: false, caseSensitive: true, wholeWord: false }));
  assert.equal(listed.stopped, "timeLimit");
  assert.equal(listingCancelled, true, "the listing was told to stop");

  const bin = await mkdtemp(join(tmpdir(), "orvlet-slow-git-"));
  await writeFile(join(bin, "git"), "#!/bin/sh\nexec /bin/sleep 10\n");
  await chmod(join(bin, "git"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = bin;
  try {
    const startedAt = Date.now();
    const stopped = ok(await find(service({ maxMs: 800 }), "oldName"));
    assert.equal(stopped.stopped, "ignoreRulesTimedOut");
    assert.deepEqual(stopped.files, [], "nothing searched without the ignore rules");
    assert.ok(Date.now() - startedAt < 5_000);
  } finally {
    process.env.PATH = savedPath;
    await rm(bin, { recursive: true, force: true });
  }
});

test("the repository is found above a project folder for the ignore note", async () => {
  const savedPath = process.env.PATH;
  process.env.PATH = "/nonexistent-orvlet-test-path";
  try {
    const nested = ok(await createWorkspaceFindReplace({ listFiles: (path) => listFiles(path), editor: createWorkspaceTextFileEditor() }).find({ workspaceRoot: join(root, "src"), query: "oldName", isRegex: false, caseSensitive: true, wholeWord: false }));
    assert.equal(nested.gitIgnoreUnknown, true, "src/ has no .git of its own; the repository is its parent");
  } finally {
    process.env.PATH = savedPath;
  }
});
