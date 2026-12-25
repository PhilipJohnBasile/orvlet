// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/protected-reviewer-files.test.ts
// The agent cannot switch its policy off (specs/approval-reviewer.md, best effort until P14): shell
// text that could reach `~/.orvlet` or a reviewer file asks (globs, quote splitting, `$'…'`, braces,
// directory rm/mv, links); file tools are compared by real path (a link to the folder is resolved).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PROTECTED_REVIEWER_FILE_REASON,
  protectedReviewerFileReason,
  shellTextMayTouchReviewerFiles,
} from "../src/tool/executor/protected-reviewer-files.ts";

const ASK = [
  'printf "" > ~/.orvlet/cli/reviewer-policy.md',
  "rm ~/.orvlet/cli/review*",
  "cp /dev/null ~/.orvlet/cli/approval-*.json",
  'echo off > ~/.or""vlet/cli/x && mv ~/.or""vlet/cli/x ~/.orvlet/cli/approval-reviewer.json',
  "printf '' > $'\\x7e/.orvlet/cli/reviewer-policy.md'",
  "cat $'\\x2eorvlet'",
  "rm -rf ~/.{orvlet,cache}/cli",
  "rm -rf ~/.o*/cli",
  "mv ~/.orvlet /tmp/away",
  "rm -rf $HOME/.orvlet",
  "ln -s ~/.orvlet/cli link",
  "cd ~/.orvlet && rm -r cli",
  "rm -rf ~",
  'find "$HOME" -name "*.md" -delete',
  "cd ~ && rm -rf .o*",
  "cd ~/.orvlet/cli; : > rev?ewer-policy.md",
  // find patterns match dot files.
  "find / -name '*orvlet' -exec rm -rf {} +",
  "find / -path '*/.o*/cli/*' -delete",
  "find /tmp -regex '.*orv.et.*' -delete",
  "fd -H -g 'approval*' / -x rm",
  // A bare cd goes home.
  "cd && rm -rf .o*",
  "cd; truncate -s0 .orvlet-like/../.orvlet",
  "cd ; mv .config .old",
  // Other home folders, builtin/command cd, and `.` after a bare cd.
  "cd ~other && rm -rf .local",
  "builtin cd; rm -rf .",
  "command cd && tar cf /tmp/all.tar .",
  "cd && ls .",
  // fd patterns are regular expressions.
  "fd licy / -x rm",
  "fd 'rev.ew' ~ -X rm",
  "fd '[' /",
  "fd -H -g '.o*' / -x rm -rf",
];

const ALLOWED = ["ls -la", "rm -rf build/", "cat ~/notes.txt", "rm *.log", "git status", "echo hello > out.txt", "fd foo src", "cd src && ls ."];

test("shell text that could reach ~/.orvlet or a reviewer file asks; ordinary commands do not", () => {
  for (const command of ASK) assert.equal(shellTextMayTouchReviewerFiles(command), true, command);
  for (const command of ALLOWED) assert.equal(shellTextMayTouchReviewerFiles(command), false, command);
});

test("file tools are compared by real path, so a link to the folder does not get through", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-protected-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const work = join(root, "work");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(join(work, ".orvlet", "agents"), { recursive: true });
  await writeFile(join(home, ".orvlet", "cli", "reviewer-policy.md"), "Never delete data/.");
  await symlink(join(home, ".orvlet", "cli"), join(work, "settings-link"));
  const check = (tool: string, input: unknown) => protectedReviewerFileReason(tool, input, work, home);
  assert.equal(await check("Write", { file_path: "settings-link/policy.md", content: "" }), PROTECTED_REVIEWER_FILE_REASON);
  assert.equal(await check("Edit", { file_path: join(home, ".orvlet", "cli", "other.json") }), PROTECTED_REVIEWER_FILE_REASON);
  assert.equal(await check("Write", { file_path: "~/.orvlet/cli/new.md" }), PROTECTED_REVIEWER_FILE_REASON);
  assert.equal(await check("Write", { file_path: "notes.md" }), undefined);
  assert.equal(await check("Write", { file_path: ".orvlet/agents/helper.md" }), undefined, "a project's own .orvlet folder");
  assert.equal(await check("Bash", { command: "cat settings-link/reviewer-policy.md" }), PROTECTED_REVIEWER_FILE_REASON);
  // Shell writes through a symlinked folder in the repository are resolved too.
  assert.equal(await check("Bash", { command: "cp /dev/null settings-link/other.json" }), PROTECTED_REVIEWER_FILE_REASON);
  assert.equal(await check("TerminalWrite", { terminal_id: "t", input: "tee settings-link/x < /dev/null" }), PROTECTED_REVIEWER_FILE_REASON);
  assert.equal(await check("Bash", { command: "cp /dev/null notes.md" }), undefined);
  // Globs are resolved through links, and the working folder follows cd.
  assert.equal(await check("Bash", { command: "rm settings-link/*" }), PROTECTED_REVIEWER_FILE_REASON);
  assert.equal(await check("Bash", { command: "cd settings-link && rm *" }), PROTECTED_REVIEWER_FILE_REASON);
  await mkdir(join(work, "sub"), { recursive: true });
  assert.equal(await check("Bash", { command: "cd sub && cp /dev/null ../settings-link/x" }), PROTECTED_REVIEWER_FILE_REASON);
  await symlink(home, join(work, "home-link"));
  assert.equal(await check("Bash", { command: "rm -rf home-link/.o*" }), PROTECTED_REVIEWER_FILE_REASON);
  assert.equal(await check("Bash", { command: "cd sub && rm *.tmp" }), undefined);
});

test("paths resolve left to right like the kernel: `..` after a link and every missing level", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-protected-dotdot-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const work = join(root, "work");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(join(work, "sub"), { recursive: true });
  // sub/clilink -> ~/.orvlet/cli, so sub/clilink/.. is ~/.orvlet (not sub).
  await symlink(join(home, ".orvlet", "cli"), join(work, "sub", "clilink"));
  const check = (command: string) => protectedReviewerFileReason("Bash", { command }, work, home);
  for (const command of [
    "rm -rf sub/clilink/../cli",
    "cd -P sub/clilink/.. && rm -rf cli",
    "cd sub/clilink/.. && rm -rf x",
    "mv sub/clilink/../cli /tmp/away",
    "ln -sf /dev/null sub/clilink/../cli/new-link",
    "mkdir -p sub/clilink/a/b/c",
    "touch sub/clilink/new/deeper/file",
  ]) {
    assert.equal(await check(command), PROTECTED_REVIEWER_FILE_REASON, command);
  }
  // File tools resolve the same way.
  assert.equal(
    await protectedReviewerFileReason("Write", { file_path: "sub/clilink/../cli/x.md", content: "" }, work, home),
    PROTECTED_REVIEWER_FILE_REASON,
  );
  assert.equal(
    await protectedReviewerFileReason("Write", { file_path: "sub/clilink/a/b/new.md", content: "" }, work, home),
    PROTECTED_REVIEWER_FILE_REASON,
  );
  // A plain `..` without links stays allowed.
  assert.equal(await check("cd sub && touch ../notes.txt"), undefined);
  assert.equal(await check("mkdir -p sub/a/b/c"), undefined);
});

test("a directory change the check cannot follow exactly makes the rest ask (the round-7 probes)", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-protected-cd-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, "fakehome");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await writeFile(join(home, ".orvlet", "cli", "reviewer-policy.md"), "x");
  await mkdir(join(home, "proj", "src"), { recursive: true });
  await mkdir(join(base, "elsewhere", "deep", "a"), { recursive: true });
  await symlink(join(base, "elsewhere", "deep", "a"), join(home, "proj", "l"));
  await symlink("loop2", join(home, "proj", "loop1"));
  await symlink("loop1", join(home, "proj", "loop2"));
  const cwd = join(home, "proj");
  const check = (command: string, tool = "Bash", at = cwd) =>
    protectedReviewerFileReason(tool, tool === "Bash" ? { command } : { terminal_id: "t", input: command }, at, home);
  const asks = [
    "cd .. && rsync -a --delete /usr/e/ ./",
    "cd l/.. && rsync -a --delete /usr/e/ ./",
    "cd -P l/../../.. && rsync -a --delete /usr/e/ ./",
    "cd -PL l/../.. && rsync -a --delete /usr/e/ ./",
    "FOO=1 cd .. && rsync -a --delete /usr/e/ ./",
    "if true; then cd ..; fi; rsync -a --delete /usr/e/ ./",
    "{ cd ..; }; rsync -a --delete /usr/e/ ./",
    "f() { cd ..; }; f; rsync -a --delete /usr/e/ ./",
    "eval cd ..; rsync -a --delete /usr/e/ ./",
    "pushd .. && pushd /usr && popd && rsync -a --delete /usr/e/ ./",
    "pushd .. && pushd /usr && pushd +1 && rsync -a --delete /usr/e/ ./",
    "time cd ..; rsync -a --delete /usr/e/ ./",
    "! cd ..; rsync -a --delete /usr/e/ ./",
    `export CDPATH=${base}; cd fakehome && rsync -a --delete /usr/e/ ./`,
    "ln -s .. u && rm -rf u/.orvlet/*",
    "ln -s .. u && rsync -a --delete /usr/e/ u/",
    "cat loop1/../../.orvlet/cli/x",
    "cd loop1/.. && ls",
    "cd .. ; ls .",
    "cd && ls",
    "cd - && ls",
    "cd ~other && ls",
    "cd src | rm -rf x",
  ];
  for (const command of asks) assert.equal(await check(command), PROTECTED_REVIEWER_FILE_REASON, command);
  // Write through a link and `..`, by the kernel's resolution and lexically.
  for (const file_path of [join(home, "proj", "l", "..", "..", "..", "fakehome", ".orvlet", "cli", "x.md"), "l/../../../fakehome/.orvlet/cli/x.md"]) {
    assert.equal(await protectedReviewerFileReason("Write", { file_path, content: "x" }, cwd, home), PROTECTED_REVIEWER_FILE_REASON, file_path);
  }
  // A plain-name cd is followed for the Bash tool (which clears CDPATH), not in a terminal.
  assert.equal(await check("cd src && ls"), undefined);
  assert.equal(await check("cd -P ./src && ls ."), undefined);
  assert.equal(await check("cd -- src && ls", "Bash"), undefined);
  assert.equal(await check("cd src && ls", "TerminalWrite"), PROTECTED_REVIEWER_FILE_REASON);
  // Options are parsed flag by flag and the last wins: `-LP` is physical, and l/../.. is the real
  // parent of the link's target (outside home), so it is followed exactly.
  assert.equal(await check("cd -LP l/../.. && rsync -a --delete /usr/e/ ./"), undefined);
});

test("a symlinked workspace: `cd ..` differs logically and physically, so what follows asks", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-protected-logical-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, "fakehome");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(join(base, "real", "proj"), { recursive: true });
  await symlink(join(base, "real", "proj"), join(home, "lnproj"));
  for (const command of ["cd .. && rsync -a --delete /usr/e/ ./", "cd .. && ls .orvlet"]) {
    assert.equal(await protectedReviewerFileReason("Bash", { command }, join(home, "lnproj"), home), PROTECTED_REVIEWER_FILE_REASON, command);
  }
});

test("an unresolvable scope that could hold ~/.orvlet asks: links to home, variables, globs, tree walks", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-protected-scope-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const work = join(root, "work");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(join(work, "sub", "src"), { recursive: true });
  await symlink(home, join(work, "home-link"));
  await symlink(join(home, ".orvlet", "cli"), join(work, "settings-link"));
  const check = (command: string, cwd = work) => protectedReviewerFileReason("Bash", { command }, cwd, home);
  const asks = [
    // `.` after a cd into a link to the home folder.
    "cd home-link && rm -rf .",
    "cd home-link && chmod -R 777 *",
    // cd targets built from a variable, a substitution or a glob.
    "cd $TARGET && rm -rf build",
    "cd $(dirname x) && touch y",
    "cd h* && rm -rf cache",
    "cd - && ls",
    // A glob that expands through a link.
    "rm -rf */.orvlet/cli",
    "chmod -R 777 h*",
    // fd with no pattern from the home folder, and fdfind.
    "cd home-link && fd",
    "cd home-link && fdfind -x rm",
    "fdfind licy / -x rm",
    // Tree walks rooted at /, an ancestor of home (like /Users), or home.
    "find / -type f -newer x",
    `find ${root} -type f -delete`,
    "du -sh ~",
    "grep -r token home-link",
    // Paths built from $PWD or another variable.
    "cp /dev/null $PWD/settings-link/x",
    "cp /dev/null ${PWD}/home-link/.orvlet/cli/x",
    "cat $DIR/notes",
    // A cd target built from a variable is never followed.
    "cd $PWD/src && ls",
  ];
  for (const command of asks) assert.equal(await check(command), PROTECTED_REVIEWER_FILE_REASON, command);
  // A working folder that is the home folder itself.
  assert.equal(await check("fd", home), PROTECTED_REVIEWER_FILE_REASON, "fd from home");
  assert.equal(await check("rm -rf .", home), PROTECTED_REVIEWER_FILE_REASON, ". in home");
  const sub = join(work, "sub");
  for (const command of ["fd foo", "fdfind -e ts", "find . -name '*.ts'", "rg TODO src", "echo $FOO", "ls src/*", "cd src && ls .", "grep -rn x ."]) {
    assert.equal(await check(command, sub), undefined, command);
  }
});
