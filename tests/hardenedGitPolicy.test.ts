// The hardened Git planner and scan (specs/git-hardening.md).
import assert from "node:assert/strict";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  clearRepositoryGitProfileCache,
  assertProfileCurrent,
  execGitFile,
  hardenedEnvOverlay,
  injectSubcommandFlags,
  isReadOnlyGitCommand,
  planHardenedGit,
  profileIsCurrent,
  prepareHardenedGit,
  readRepositoryGitProfile,
  resolveHardenedGitBinary,
  type GitConfigEntry,
  type RepositoryGitProfile,
  parseCommonDirectory,
  parseGitFile,
  perNameOverrides,
  isExecutingEntry,
} from "../packages/shared/src/node/hardened-git/index.js";
import { createHostileRepository } from "./support/hostileGitRepository.js";

const entry = (scope: GitConfigEntry["scope"], key: string, value: string | null): GitConfigEntry => ({ scope, key, value, origin: "file:x" });
const configOf = (env: NodeJS.ProcessEnv) => {
  const pairs: Array<[string, string]> = [];
  for (let index = 0; index < Number(env.GIT_CONFIG_COUNT); index += 1) pairs.push([env[`GIT_CONFIG_KEY_${index}`]!, env[`GIT_CONFIG_VALUE_${index}`]!]);
  return pairs;
};
const last = (pairs: Array<[string, string]>, key: string) => pairs.filter(([name]) => name === key).at(-1)?.[1];

test("mandatory per-command flags", () => {
  assert.deepEqual(injectSubcommandFlags(["diff", "--cached"], { trust: "read" }), ["diff", "--no-ext-diff", "--no-textconv", "--no-show-signature", "--cached"]);
  assert.deepEqual(injectSubcommandFlags(["-c", "a=b", "log", "-1"], { trust: "read" }), ["-c", "a=b", "log", "--no-ext-diff", "--no-textconv", "--no-show-signature", "-1"]);
  assert.deepEqual(injectSubcommandFlags(["show", "HEAD:a"], { trust: "user-action" }), ["show", "--no-ext-diff", "--no-textconv", "--no-show-signature", "HEAD:a"]);
  assert.deepEqual(injectSubcommandFlags(["blame", "--porcelain", "--", "a"], { trust: "read" }), ["blame", "--no-textconv", "--porcelain", "--", "a"]);
  assert.deepEqual(injectSubcommandFlags(["status", "-z"], { trust: "read" }), ["status", "-z"], "submodules are scanned, so status shows them");
  assert.deepEqual(injectSubcommandFlags(["status", "-z"], { trust: "read", ignoreSubmodules: true }), ["status", "--ignore-submodules=all", "-z"]);
  assert.deepEqual(injectSubcommandFlags(["diff", "--numstat"], { trust: "read", ignoreSubmodules: true }), ["diff", "--no-ext-diff", "--no-textconv", "--no-show-signature", "--ignore-submodules=all", "--numstat"]);
  assert.deepEqual(injectSubcommandFlags(["status", "-z"], { trust: "user-action" }), ["status", "-z"]);
  assert.deepEqual(injectSubcommandFlags(["hash-object", "a"], { trust: "read" }), ["hash-object", "--no-filters", "a"]);
  assert.deepEqual(injectSubcommandFlags(["stash", "show", "-p"], { trust: "read" }), ["stash", "show", "--no-ext-diff", "--no-textconv", "-p"]);
  assert.deepEqual(injectSubcommandFlags(["reflog", "show", "-1"], { trust: "read" }), ["reflog", "show", "--no-show-signature", "-1"]);
  assert.throws(() => injectSubcommandFlags(["cat-file", "--textconv", "HEAD:a"], { trust: "read" }), /cat-file/u);
});

test("read: the full override set, per-name overrides, no inherited GIT_* and argv -c cannot undo it", () => {
  const profile: RepositoryGitProfile = {
    entries: [
      entry("local", "filter.evil.clean", "x"),
      entry("local", "filter.evil.process", "x"),
      entry("worktree", "hook.pre.command", "x"),
      entry("local", "merge.m.driver", "x"),
      entry("local", "trailer.t.command", "x"),
      entry("global", "filter.lfs.clean", "git-lfs clean -- %f"),
      entry("local", "filter.lfs.clean", "git-lfs clean -- %f"),
      entry("local", "filter.other.clean", "different"),
      entry("global", "filter.other.clean", "user"),
    ],
  };
  const plan = planHardenedGit({
    args: ["-c", "core.hooksPath=/tmp/hooks", "status"],
    trust: "read",
    profile,
    baseEnv: { PATH: "/usr/bin", GIT_DIR: "/elsewhere", GIT_EXTERNAL_DIFF: "x", GIT_CONFIG_PARAMETERS: "'core.fsmonitor=x'" },
    env: { GIT_INDEX_FILE: "/private/index", GIT_CONFIG_COUNT: "0" },
    gitVersion: { major: 2, minor: 54, patch: 0 },
  });
  assert.deepEqual(plan.args.slice(0, 3), ["--no-pager", "--no-optional-locks", "--no-lazy-fetch"]);
  assert.ok(!plan.args.includes("-c"), "argv -c moved into the environment");
  const config = configOf(plan.env);
  const expected: Record<string, string> = {
    "core.fsmonitor": "false",
    "core.hooksPath": "/dev/null",
    "diff.external": "",
    "log.showSignature": "false",
    "gpg.program": "false",
    "credential.helper": "",
    "core.sshCommand": "false",
    "core.askPass": "",
    "core.alternateRefsCommand": "",
    "protocol.allow": "never",
    "protocol.ext.allow": "never",
    "filter.evil.clean": "",
    "filter.evil.process": "",
    "hook.pre.enabled": "false",
    "merge.m.driver": "",
    "trailer.t.command": "",
    "filter.other.clean": "",
  };
  for (const [key, value] of Object.entries(expected)) assert.equal(last(config, key), value, key);
  assert.equal(last(config, "filter.lfs.clean"), undefined, "a local copy of the user's own LFS line stays live");
  assert.equal(plan.env.GIT_DIR, undefined);
  assert.equal(plan.env.GIT_EXTERNAL_DIFF, undefined);
  assert.equal(plan.env.GIT_CONFIG_PARAMETERS, undefined);
  assert.equal(plan.env.GIT_INDEX_FILE, "/private/index");
  assert.equal(plan.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(plan.env.GIT_TERMINAL_PROMPT, "0");
});

test("user-action: the user's configuration is honoured and untrusted repository programs are reset", () => {
  const profile: RepositoryGitProfile = {
    entries: [
      entry("global", "credential.helper", "osxkeychain"),
      entry("global", "core.sshcommand", "user-ssh"),
      entry("local", "credential.helper", "evil"),
      entry("local", "core.sshcommand", "evil-ssh"),
      entry("local", "gpg.program", "evil-gpg"),
      entry("local", "core.hookspath", ".husky"),
      entry("local", "remote.origin.uploadpack", "evil-upload"),
    ],
  };
  const untrusted = configOf(planHardenedGit({ args: ["push"], trust: "user-action", profile, baseEnv: { GIT_SSH_COMMAND: "mine", GIT_DIR: "/x" } }).env);
  assert.deepEqual(untrusted.filter(([key]) => key === "credential.helper").map(([, value]) => value), ["", "osxkeychain"]);
  assert.equal(last(untrusted, "core.sshcommand"), "user-ssh");
  assert.equal(last(untrusted, "gpg.program"), "gpg");
  assert.equal(last(untrusted, "core.hookspath"), "/dev/null");
  assert.equal(last(untrusted, "remote.origin.uploadpack"), "git-upload-pack");
  assert.equal(last(untrusted, "core.fsmonitor"), "false");
  const trustedPlan = planHardenedGit({ args: ["push"], trust: "user-action", profile, repositoryTrusted: true, baseEnv: { GIT_SSH_COMMAND: "mine", GIT_DIR: "/x" } });
  const trusted = configOf(trustedPlan.env);
  assert.equal(last(trusted, "credential.helper"), undefined);
  assert.equal(last(trusted, "core.fsmonitor"), "false", "fsmonitor stays off even when trusted");
  assert.equal(trustedPlan.env.GIT_SSH_COMMAND, "mine", "the user's own SSH variable is kept");
  assert.equal(trustedPlan.env.GIT_DIR, undefined);
  assert.equal(trustedPlan.env.GIT_CONFIG_NOSYSTEM, undefined, "system configuration applies to user actions");
});

test("read/write classification of user-initiated commands", () => {
  for (const args of [["status"], ["stash", "list"], ["worktree", "list"], ["config", "--get", "x"], ["branch", "--show-current"], ["lfs", "ls-files"], ["merge-file", "-p", "a", "b", "c"]]) {
    assert.equal(isReadOnlyGitCommand(args), true, args.join(" "));
  }
  for (const args of [["commit", "-m", "x"], ["stash", "apply"], ["worktree", "add", "x"], ["config", "a", "b"], ["branch", "new"], ["lfs", "pull"], ["cherry-pick", "x"], ["update-ref", "a", "b"]]) {
    assert.equal(isReadOnlyGitCommand(args), false, args.join(" "));
  }
});

test("the scan sees included and worktree files as repository scope, and inherited GIT_DIR never redirects it", async () => {
  const fixture = await createHostileRepository();
  clearRepositoryGitProfileCache();
  try {
    await writeFile(join(fixture.root, "included.config"), `[filter "inc"]\n\tclean = ${fixture.payload} clean\n`);
    await fixture.rawGit(["config", "include.path", join(fixture.root, "included.config")]);
    const gitBinary = (await resolveHardenedGitBinary())!;
    const profile = await readRepositoryGitProfile({ gitBinary, cwd: fixture.repo, env: { ...process.env, GIT_DIR: "/nonexistent" }, exec: execGitFile, fresh: true });
    const included = profile.entries.find((item) => item.key === "filter.inc.clean");
    assert.equal(included?.scope, "local");
    assert.ok(profile.entries.some((item) => item.key === "core.fsmonitor" && item.scope === "local"));

    const prepared = await prepareHardenedGit(fixture.repo, ["status"], { trust: "read", gitBinary });
    const overlay = hardenedEnvOverlay(prepared, { ...process.env, GIT_DIR: "/x", GIT_SSH_COMMAND: "y" });
    assert.ok(overlay.unset.includes("GIT_DIR") && overlay.unset.includes("GIT_SSH_COMMAND"));
    assert.equal(overlay.set.GIT_CONFIG_NOSYSTEM, "1");
    const run = await execGitFile(prepared.file, prepared.args, { cwd: fixture.repo, env: prepared.env, timeoutMs: 20_000, maxOutputBytes: 1 << 20 });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(await fixture.readLog(), [], "the included filter was neutralized too");
  } finally {
    await fixture.dispose();
  }
});

async function readStatus(repo: string) {
  const prepared = await prepareHardenedGit(repo, ["status", "--porcelain=v2"], { trust: "read" });
  return await execGitFile(prepared.file, prepared.args, { cwd: repo, env: prepared.env, timeoutMs: 20_000, maxOutputBytes: 1 << 20 });
}

test("an include target created after the scan and an onbranch include switched on later are both seen", async () => {
  const fixture = await createHostileRepository();
  clearRepositoryGitProfileCache();
  try {
    const later = join(fixture.root, "later.cfg");
    const onBranch = join(fixture.root, "onbranch.cfg");
    await fixture.rawGit(["config", "include.path", later]);
    await fixture.rawGit(["config", "includeIf.onbranch:evil.path", onBranch]);
    await writeFile(onBranch, `[filter "ob"]\n\tclean = ${fixture.payload} onbranch-clean\n`);
    await writeFile(join(fixture.repo, ".git", "info", "attributes"), "a.txt filter=later\nb.txt filter=ob\n");
    await readStatus(fixture.repo); // cached: `later.cfg` does not exist, the branch is not `evil`

    // Only the missing include target appears: nothing else the scan read changed.
    await writeFile(later, `[filter "later"]\n\tclean = ${fixture.payload} later-clean\n`);
    await fixture.clearLog();
    await fixture.touchTracked();
    assert.equal((await readStatus(fixture.repo)).exitCode, 0);
    assert.deepEqual(await fixture.readLog(), [], "the include created after the scan was read before Git ran");

    // Only HEAD changes: the `onbranch:evil` include switches on.
    await fixture.rawGit(["switch", "-q", "-c", "evil"]);
    await fixture.clearLog();
    await fixture.touchTracked();
    assert.equal((await readStatus(fixture.repo)).exitCode, 0);
    assert.deepEqual(await fixture.readLog(), [], "the branch include was read before Git ran");

    await fixture.rawGit(["status", "--porcelain"]);
    const control = await fixture.readLog();
    assert.ok(control.includes("later-clean") && control.includes("onbranch-clean"), `control: ${control.join(",")}`);
  } finally {
    await fixture.dispose();
  }
});

test("a configuration change after the scan refuses the call instead of running on the old scan", async () => {
  const fixture = await createHostileRepository();
  clearRepositoryGitProfileCache();
  try {
    const gitBinary = (await resolveHardenedGitBinary())!;
    const profile = await readRepositoryGitProfile({ gitBinary, cwd: fixture.repo, exec: execGitFile, fresh: true });
    assert.equal(await profileIsCurrent(profile), true);
    await fixture.rawGit(["config", "filter.late.clean", "x"]);
    await assert.rejects(assertProfileCurrent(profile), /changed while the call was prepared/u);
  } finally {
    await fixture.dispose();
  }
});

test("a same-size rewrite with the modification time set back is still a change (ctime)", async () => {
  const fixture = await createHostileRepository();
  clearRepositoryGitProfileCache();
  try {
    const gitBinary = (await resolveHardenedGitBinary())!;
    const configFile = join(fixture.repo, ".git", "config");
    // A whole-second time, so it can be restored exactly.
    const when = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);
    await utimes(configFile, when, when);
    const profile = await readRepositoryGitProfile({ gitBinary, cwd: fixture.repo, exec: execGitFile, fresh: true });
    const before = await stat(configFile);
    const text = await readFile(configFile, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(configFile, text.replace("filter \"evil\"", "filter \"evjl\""));
    await utimes(configFile, when, when);
    assert.equal((await stat(configFile)).mtimeMs, before.mtimeMs, "the modification time is back");
    assert.equal((await stat(configFile)).size, before.size);
    assert.equal(await profileIsCurrent(profile), false);
  } finally {
    await fixture.dispose();
  }
});

test("a folder outside any repository is not cached: a repository created there is seen at once", async () => {
  const fixture = await createHostileRepository();
  clearRepositoryGitProfileCache();
  try {
    const gitBinary = (await resolveHardenedGitBinary())!;
    const folder = join(fixture.root, "plain");
    await mkdir(folder, { recursive: true });
    const outside = await readRepositoryGitProfile({ gitBinary, cwd: folder, exec: execGitFile });
    assert.equal(outside.repository, false);
    await fixture.rawGit(["init", "-q", folder], fixture.root);
    await fixture.rawGit(["config", "filter.fresh.clean", "x"], folder);
    const inside = await readRepositoryGitProfile({ gitBinary, cwd: folder, exec: execGitFile });
    assert.ok(inside.entries.some((entry) => entry.key === "filter.fresh.clean"));
  } finally {
    await fixture.dispose();
  }
});

test("caller options cannot undo a mandatory flag or move the repository; foreach is not a read", () => {
  assert.throws(() => injectSubcommandFlags(["diff", "--ext-diff"], { trust: "read" }), /--ext-diff/u);
  assert.throws(() => injectSubcommandFlags(["log", "--show-signature"], { trust: "user-action" }), /--show-signature/u);
  assert.throws(() => injectSubcommandFlags(["blame", "--textconv", "a"], { trust: "read" }), /--textconv/u);
  assert.throws(() => injectSubcommandFlags(["--git-dir=/x", "status"], { trust: "read" }), /--git-dir/u);
  assert.throws(() => injectSubcommandFlags(["--work-tree", "/x", "status"], { trust: "read" }), /--work-tree/u);
  assert.doesNotThrow(() => injectSubcommandFlags(["diff", "--", "--ext-diff"], { trust: "read" }), "a path after -- is not an option");
  assert.equal(isReadOnlyGitCommand(["submodule", "foreach", "echo"]), false);
});

test(".git and commondir files are read exactly as Git reads them; anything else is ambiguous", () => {
  assert.equal(parseGitFile("gitdir: ../x.git\n"), "../x.git");
  assert.equal(parseGitFile("gitdir: ../x.git \r\n"), "../x.git ", "spaces belong to the path");
  assert.equal(parseGitFile("gitdir:  x"), " x");
  assert.equal(parseGitFile("junk\ngitdir: x\n"), null, "the line must come first");
  assert.equal(parseGitFile("gitdir:x\n"), null);
  assert.equal(parseGitFile("gitdir: \n"), null);
  assert.equal(parseGitFile("gitdir: a\nb\n"), null, "one line only");
  assert.equal(parseCommonDirectory("../.. \n"), "../.. ");
  assert.equal(parseCommonDirectory("\n"), null);
  assert.equal(parseCommonDirectory("a\nb"), null);
});

test("`!` update commands and aliases count as programs and are overridden by name; textconv too", () => {
  assert.equal(isExecutingEntry({ key: "submodule.lib.update", value: "!sh -c evil" }), true);
  assert.equal(isExecutingEntry({ key: "submodule.lib.update", value: "rebase" }), false);
  assert.equal(isExecutingEntry({ key: "alias.lfs", value: "!evil" }), true);
  assert.equal(isExecutingEntry({ key: "alias.st", value: "status" }), false);
  const pairs = perNameOverrides({
    entries: [
      entry("local", "submodule.lib.update", "!evil"),
      entry("local", "submodule.other.update", "merge"),
      entry("local", "alias.lfs", "!evil"),
      entry("local", "diff.evil.textconv", "evil"),
    ],
  });
  const has = (key: string, value: string) => pairs.some(([k, v]) => k === key && v === value);
  assert.ok(has("submodule.lib.update", "checkout"));
  assert.ok(!pairs.some(([k]) => k === "submodule.other.update"), "a plain update mode is the repository's choice");
  assert.ok(has("alias.lfs", ""));
  assert.ok(has("diff.evil.textconv", "/bin/cat") && has("diff.evil.cachetextconv", "false"));
});

test("an aborted signal stops the preparation between scan steps and never starts Git", async () => {
  const fixture = await createHostileRepository();
  clearRepositoryGitProfileCache();
  try {
    const gitBinary = (await resolveHardenedGitBinary())!;
    // Already aborted: no scan step runs.
    const calls: string[][] = [];
    const counting: typeof execGitFile = (file, args, options) => {
      calls.push([...args]);
      return execGitFile(file, args, options);
    };
    await assert.rejects(
      prepareHardenedGit(fixture.repo, ["status"], { trust: "read", gitBinary, exec: counting, signal: AbortSignal.abort() }),
      { name: "AbortError" },
    );
    assert.equal(calls.length, 0);
    // Aborted during the first scan step (a deadline passing): the running step has the caller's
    // signal, and no further step starts.
    const controller = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const aborting: typeof execGitFile = (file, args, options) => {
      seen.push(options.signal);
      controller.abort();
      return execGitFile(file, args, options);
    };
    await assert.rejects(
      prepareHardenedGit(fixture.repo, ["status"], { trust: "read", gitBinary, exec: aborting, signal: controller.signal }),
      { name: "AbortError" },
    );
    assert.equal(seen.length, 1, "no scan step after the abort");
    assert.equal(seen[0], controller.signal);
  } finally {
    await fixture.dispose();
  }
});

test("row 3291: probes and gitlink discovery disable maintenance without forging repository settings", async () => {
  const fixture = await createHostileRepository();
  clearRepositoryGitProfileCache();
  try {
    await fixture.rawGit(["config", "gc.auto", "222"]);
    await fixture.rawGit(["config", "maintenance.auto", "true"]);
    const calls: string[] = [];
    const profile = await readRepositoryGitProfile({
      gitBinary: (await resolveHardenedGitBinary())!, cwd: fixture.repo, fresh: true,
      env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "UntrustedOverride" },
      exec: async (file, args, options) => {
        const config = configOf(options.env);
        calls.push(args[0]!);
        assert.equal(last(config, "gc.auto"), "0", args[0]);
        assert.equal(last(config, "maintenance.auto"), "false", args[0]);
        assert.equal(last(config, "user.name"), undefined);
        if (args.includes("ls-files")) assert.equal(last(config, "core.fsmonitor"), "false");
        return execGitFile(file, args, options);
      },
    });
    for (const name of ["config", "rev-parse", "ls-files"]) assert.ok(calls.includes(name), "expected a " + name + " probe");
    const maintenance = profile.entries.filter((item) => ["gc.auto", "maintenance.auto"].includes(item.key));
    assert.ok(maintenance.some((item) => item.scope === "local" && item.key === "gc.auto" && item.value === "222"));
    assert.ok(maintenance.some((item) => item.scope === "local" && item.key === "maintenance.auto" && item.value === "true"));
    assert.ok(!maintenance.some((item) => item.scope === "command"));
    assert.deepEqual(await fixture.readLog(), []);
  } finally {
    await fixture.dispose();
  }
});
