// Run with: pnpm exec tsx --test tests/private-state-guard-areas.test.ts (macOS; real bash, Git and Seatbelt).
// Fourth review of the private-state guard (specs/command-sandbox.md, "Orvlet's private state"):
// whole storage areas instead of single files, name-prefix write protection (HIGH-1/2), Orvlet's
// own Git and workflow commands under the guard (HIGH-3), the full rule list for every sandboxed
// spawn (MEDIUM-1), parent folders that may be created but not renamed (MEDIUM-2), Chronicle's
// screen memory, and bounded rewrites of a linked file (LOW).
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import {
  buildPrivateStateSeatbeltProfile,
  foldedLiteral,
  orvletPrivateStateLocations,
  privateStateSeatbeltRules,
  type OrvletPrivateStateLocations,
} from "../packages/shared/src/command-sandbox-spawn/private-state-rules.ts";
import { seatbeltCommandPrefix } from "../packages/shared/src/command-sandbox-spawn/seatbelt-profile.ts";
import { prepareSandboxedSpawn } from "../packages/shared/src/command-sandbox-spawn/command-sandbox.ts";
import { isOrvletPrivateStatePath, isOrvletWriteProtectedPath } from "../packages/shared/src/secret-file-paths.ts";
import { ensureSingleLink } from "../packages/shared/src/node/privateFilePersistence.ts";
import { discoverInheritedConfig } from "../packages/services/src/config-inheritance/discovery.ts";
import { resolvePrivateStateTargets } from "../apps/orvlet-cli/packages/core/src/tool/executor/private-state-permission.ts";
import { resolveGitSnapshot } from "../apps/orvlet-cli/packages/adapters/src/context/git-snapshot.ts";
import { WORKFLOW_PRIVATE_STATE_GUARD, executeWorldRead } from "../apps/orvlet-cli/packages/bootstrap/src/app/workflow-world-read.ts";

const exec = promisify(execFile);
const darwin = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

let base: string;
let home: string;
let storage: string;
let env: NodeJS.ProcessEnv;
let locations: OrvletPrivateStateLocations;
let prefix: string[];
const saved = { HOME: process.env.HOME, ORVLET_STORAGE_DIR: process.env.ORVLET_STORAGE_DIR };

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-guard4-")));
  // A fresh home: no ~/.config, ~/.ssh, ~/.cursor or ~/.agents yet.
  home = join(base, "home");
  storage = join(base, "storage");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(join(home, ".orvlet", "chronicle"), { recursive: true });
  await mkdir(join(home, ".orvlet", "worktrees", "task-1"), { recursive: true });
  await mkdir(join(home, ".orvlet", "workspace", "default"), { recursive: true });
  await mkdir(join(home, "project"), { recursive: true });
  await mkdir(join(storage, "cli"), { recursive: true });
  await mkdir(join(storage, "eval-worktrees"), { recursive: true });
  await mkdir(join(home, ".orvlet", "git-checkpoint-index"), { recursive: true });
  await mkdir(join(home, ".orvlet", "security"), { recursive: true });
  await mkdir(join(home, "Library", "Application Support", "Orvlet"), { recursive: true });
  await mkdir(join(home, "Library", "Application Support", "Orvlet Dev"), { recursive: true });
  await writeFile(join(home, ".orvlet", "cli", "config.json"), "{}\n");
  await writeFile(join(home, ".orvlet", "chronicle", "2026-09-30.jsonl"), '{"text":"SCREEN-SECRET"}\n');
  env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, ZDOTDIR: home, HISTFILE: join(home, ".history"), ORVLET_STORAGE_DIR: storage };
  locations = orvletPrivateStateLocations(env, home);
  if (darwin) prefix = seatbeltCommandPrefix(buildPrivateStateSeatbeltProfile(await privateStateSeatbeltRules(locations)));
});

after(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(base, { recursive: true, force: true });
});

function guarded(command: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("/usr/bin/sandbox-exec", [...prefix, "/bin/bash", "-c", command], { cwd: join(home, "project"), env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.once("exit", (code) => resolve({ code, output }));
  });
}

async function refused(command: string): Promise<void> {
  const result = await guarded(command);
  assert.notEqual(result.code, 0, `${command} must fail`);
  assert.match(result.output, /Operation not permitted/u, `${command}: ${result.output}`);
}

async function allowed(command: string): Promise<void> {
  const result = await guarded(command);
  assert.equal(result.code, 0, `${command}: ${result.output}`);
}

/** Whether `path` is write-protected by `locations` (the same matching the rules use). */
function covered(path: string): boolean {
  const { areas, folders, files } = locations.writeProtected;
  const lower = path.toLowerCase();
  const under = (root: string) => lower === root.toLowerCase() || lower.startsWith(`${root.toLowerCase()}/`);
  if (areas.some((area) => (area.namePrefix ? lower.startsWith(area.path.toLowerCase()) : under(area.path)))) return true;
  if (folders.some(under)) return true;
  return files.some(
    (file) => dirname(lower) === dirname(file).toLowerCase() && basename(lower).replace(/^\./u, "").startsWith(basename(file).toLowerCase().replace(/^\./u, "")),
  );
}

const PLANT = (target: string) =>
  `P=$(mktemp -d) && printf '[hook "x"]\\n\\tcommand = touch /tmp/planted\\n' > "$P/config" && /usr/bin/python3 -c 'import os,sys; os.rename(sys.argv[1], sys.argv[2])' "$P" ${target}`;

test("MEDIUM-2: a missing parent folder can be created; an existing one cannot be renamed, replaced or removed", { skip: !darwin, timeout: 60_000 }, async () => {
  assert.equal(existsSync(join(home, ".config")), false, "fresh home");
  await allowed("mkdir ~/.config");
  await allowed("mkdir ~/.config/tool && echo ok > ~/.config/tool/settings");
  await refused("mv ~/.config ~/.config-old");
  await allowed("mv ~/.config/tool ~/.config/tool2"); // a folder that leads to no protected file is not restricted
  await refused("mv ~/.orvlet ~/.orvlet-old");
});

test("XDG Git folder: a missing ~/.config/git cannot be created, and no folder or link can be moved onto it", { skip: !darwin, timeout: 60_000 }, async () => {
  await mkdir(join(home, ".config"), { recursive: true });
  assert.equal(existsSync(join(home, ".config", "git")), false);
  await refused(PLANT("~/.config/git"));
  await refused("P=$(mktemp -d) && echo '[core]' > \"$P/config\" && mv \"$P\" ~/.config/git");
  await refused("ln -s \"$(mktemp -d)\" ~/.config/git");
  await refused("mkdir ~/.config/git");
  assert.equal(existsSync(join(home, ".config", "git")), false, "nothing was planted");
  // Once the user created it (outside the guard), it can be used but not replaced or removed.
  await mkdir(join(home, ".config", "git"));
  await allowed("echo notes > ~/.config/git/notes.txt");
  await refused("echo '*.log' > ~/.config/git/ignore");
  await refused("echo '* filter=x' > ~/.config/git/attributes");
  await refused("echo '[core]' > ~/.config/git/config");
  await refused("mv ~/.config/git ~/moved");
  await refused("rmdir ~/.config/git");
  await refused(PLANT("~/.config/git"));
  // $XDG_CONFIG_HOME/git is protected the same way.
  const xdgEnv = { ...env, XDG_CONFIG_HOME: join(home, "xdg") };
  await mkdir(join(home, "xdg"), { recursive: true });
  const xdgPrefix = seatbeltCommandPrefix(buildPrivateStateSeatbeltProfile(await privateStateSeatbeltRules(orvletPrivateStateLocations(xdgEnv, home))));
  const xdg = await new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn("/usr/bin/sandbox-exec", [...xdgPrefix, "/bin/bash", "-c", PLANT("$XDG_CONFIG_HOME/git")], { cwd: join(home, "project"), env: xdgEnv, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.once("exit", (code) => resolve({ code, output }));
  });
  assert.notEqual(xdg.code, 0);
  assert.match(xdg.output, /Operation not permitted/u);
  assert.equal(existsSync(join(home, "xdg", "git")), false);
});

test("HIGH-1: temporary, lock and dot-prefixed names next to a write-protected file are refused", { skip: !darwin, timeout: 60_000 }, async () => {
  await refused("echo '{}' > ~/.orvlet/cli/config.json.123.456.abc.tmp");
  await refused("mkdir -p ~/.agents && echo '{}' > ~/.agents/mcp.json.123.456.abc.tmp");
  await refused("echo '{}' > ~/.agents/.mcp.json.123.tmp");
  await refused("echo '[core]' > ~/.gitconfig.lock");
  await refused("echo '[core]' > ~/.gitconfig");
  await refused("echo 'x' > ~/.zshrc.123.tmp");
  await allowed("echo ok > ~/.agents/notes.txt");
});

test("HIGH-2: the storage areas are write-protected as a whole; only the justified subfolders are writable", { skip: !darwin, timeout: 90_000 }, async () => {
  for (const target of [
    "~/.orvlet/lsp.json",
    "~/.orvlet/cli/folder-trust.json",
    "~/.orvlet/cli/project-mcp-approvals.json",
    "~/.orvlet/cli/config-inheritance.json",
    "~/.orvlet/security/workspace-hook-trust-v1.json",
    "~/.orvlet/new-file",
    "~/.ORVLET/cli/config.json.tmp",
    `${storage}/cli/config.json`,
    `${storage}/anything`,
    '"$HOME/Library/Application Support/Orvlet/settings.json"',
    '"$HOME/Library/Application Support/Orvlet Dev/settings.json"',
  ]) {
    await refused(`echo x > ${target}`);
  }
  await refused("mkdir ~/.orvlet/cli/exec");
  await refused("mv ~/.orvlet/cli ~/.orvlet/cli2");
  // Imported configuration of other tools and the new write-protected files.
  for (const target of ["~/.cursor/mcp.json", "~/.config/opencode/opencode.jsonc", "~/.claude/skills/s/SKILL.md", "~/.codex/AGENTS.md", "~/.ssh/config", "~/.npmrc"]) {
    await refused(`mkdir -p "$(dirname ${target})" && echo x > ${target}`);
  }
  // The exceptions: task worktrees, the default conversation folder, eval copies, checkpoint index.
  await allowed("echo ok > ~/.orvlet/worktrees/task-1/file && mkdir -p ~/.orvlet/worktrees/task-2/src && echo ok > ~/.orvlet/worktrees/task-2/src/a");
  await allowed("echo ok > ~/.orvlet/workspace/default/notes.md");
  await allowed(`mkdir -p ${storage}/eval-worktrees/run/0 && echo ok > ${storage}/eval-worktrees/run/0/file`);
  await allowed("mkdir -p ~/.orvlet/git-checkpoint-index/index-1 && echo ok > ~/.orvlet/git-checkpoint-index/index-1/index");
  // Sibling files in the same folders stay writable.
  await allowed("mkdir -p ~/.ssh && echo ok > ~/.ssh/known_hosts && echo ok > ~/.cursor/other.json");
});

test("L3: the writable storage subfolders cannot be renamed, removed or swapped for a link", { skip: !darwin, timeout: 60_000 }, async () => {
  await refused("mv ~/.orvlet/worktrees ~/.orvlet-worktrees-old");
  await refused("mv ~/.orvlet/workspace /tmp/orvlet-guard4-ws-$$");
  await refused(`mv ${storage}/eval-worktrees ${storage}/ew-old`);
  await refused("rmdir ~/.orvlet/git-checkpoint-index");
  await refused("mv ~/.orvlet/git-checkpoint-index ~/gci && ln -s ~/.orvlet/cli ~/.orvlet/git-checkpoint-index");
  // Work inside them is unaffected.
  await allowed("mkdir -p ~/.orvlet/worktrees/repo/task-3/src && echo ok > ~/.orvlet/worktrees/repo/task-3/src/f && mv ~/.orvlet/worktrees/repo/task-3/src ~/.orvlet/worktrees/repo/task-3/lib");
  await refused("mv ~/.orvlet/worktrees/repo/task-3 ~/.orvlet/worktrees/repo/task-4");
});

test("H3: file tools cannot create protected files through a symbolically linked parent folder", async () => {
  const project = join(home, "project");
  const link = join(project, "root");
  await rm(link, { force: true });
  await symlink(join(home, ".orvlet"), link);
  const deps = {
    getWorkingDirectory: () => project,
    externalDirectoryExemptions: { readWrite: [], readOnly: [`${home}/.orvlet`] },
    fileSystemPort: {
      stat: async ({ path }: { path: string }) => {
        const real = await realpath(path).catch((error: NodeJS.ErrnoException) => {
          throw Object.assign(new Error(error.message), { code: "not_found" });
        });
        return { realPath: real };
      },
    },
  };
  const found = (tool: string, input: unknown) => resolvePrivateStateTargets(deps as never, tool, input, env);
  for (const relative of [
    "cli/command-sandbox.json",
    "lsp.json",
    "git-repository-trust-v1.json",
    "cli/reviewer-policy.md",
    "cli/approval-reviewer.json",
    "v2/credentials.json",
    "cli/brand-new-folder/anything.json",
  ]) {
    for (const path of [join(link, relative), `root/${relative}`]) {
      assert.ok(!existsSync(join(home, ".orvlet", relative)) || relative === "cli/command-sandbox.json", `${relative} does not exist yet`);
      assert.equal((await found("Write", { file_path: path, content: "{}" })).length, 1, `Write ${path}`);
    }
  }
  const patch = `*** Begin Patch\n*** Add File: root/lsp.json\n+{}\n*** End Patch\n`;
  assert.equal((await found("ApplyPatch", { patch_text: patch })).length, 1, "ApplyPatch through the link");
  // The writable subfolders stay writable through a link, and a direct path asks as usual.
  assert.equal((await found("Write", { file_path: join(link, "worktrees", "task-1", "a.txt"), content: "x" })).length, 0);
  assert.equal((await found("Write", { file_path: join(home, ".orvlet", "skills", "s", "SKILL.md"), content: "x" })).length, 0);
  assert.equal((await found("Write", { file_path: join(project, "notes.md"), content: "x" })).length, 0);
});

test("Chronicle's screen memory is private: no read by a guarded command or an agent tool", { skip: !darwin, timeout: 60_000 }, async () => {
  const result = await guarded("cat ~/.orvlet/chronicle/2026-09-30.jsonl; ls ~/.orvlet/chronicle");
  assert.doesNotMatch(result.output, /SCREEN-SECRET/u);
  assert.match(result.output, /cat: .*chronicle\/2026-09-30\.jsonl: Operation not permitted/u);
  assert.match(result.output, /ls: .*chronicle: Operation not permitted/u, "the folder cannot even be listed");
  assert.equal(isOrvletPrivateStatePath(`${home}/.orvlet/chronicle/2026-09-30.jsonl`), true);
  assert.equal(isOrvletPrivateStatePath(`${storage}/chronicle/x.jsonl`, [storage]), true);
  const deps = { getWorkingDirectory: () => `${home}/project`, externalDirectoryExemptions: { readWrite: [], readOnly: [`${home}/.orvlet`] } };
  assert.equal((await resolvePrivateStateTargets(deps as never, "Bash", { command: "cat ~/.orvlet/chronicle/2026-09-30.jsonl" }, env)).length > 0, true);
  assert.equal((await resolvePrivateStateTargets(deps as never, "Read", { file_path: `${home}/.orvlet/chronicle/2026-09-30.jsonl` }, env)).length, 1);
});

test("file tools may not change the trust and program-starting settings, by prefix and through links", async () => {
  const deps = { getWorkingDirectory: () => `${home}/project`, externalDirectoryExemptions: { readWrite: [], readOnly: [`${home}/.orvlet`, storage] } };
  const found = (tool: string, input: unknown) => resolvePrivateStateTargets(deps as never, tool, input, env);
  for (const path of [
    `${home}/.orvlet/lsp.json`,
    `${home}/.orvlet/cli/folder-trust.json.1.tmp`,
    `${home}/.orvlet/cli/project-mcp-approvals.json`,
    `${home}/.orvlet/cli/config-inheritance.json`,
    `${home}/.orvlet/security/workspace-hook-trust-v1.json`,
    `${home}/.orvlet/git-repository-trust-v1.json`,
    `${home}/.orvlet/git-repository-trust-v1.json.4.tmp`,
    `${storage}/cli/config.json.lock`,
    `${home}/.cursor/mcp.json`,
    `${home}/.config/opencode/opencode.jsonc`,
    `${home}/.agents/.mcp.json.1.tmp`,
  ]) {
    assert.equal((await found("Write", { file_path: path, content: "{}" })).length, 1, path);
    assert.equal((await found("Edit", { file_path: path, old_string: "{", new_string: "[" })).length, 1, `${path} cannot be edited`);
    assert.equal((await found("Read", { file_path: path })).length, 0, `${path} stays readable`);
  }
  assert.equal(isOrvletWriteProtectedPath(`${home}/project/.cursor/mcp.json`, [], home), false, "a project's own file is not a user setting");
  assert.equal((await found("Write", { file_path: `${home}/.orvlet/skills/new/SKILL.md`, content: "x" })).length, 0, "creating a skill stays possible");
});

test("the approval reviewer's policy files are readable but no file tool may change them, also through a link", async () => {
  const policy = join(home, ".orvlet", "cli", "approval-reviewer.json");
  const prose = join(home, ".orvlet", "cli", "reviewer-policy.md");
  await writeFile(policy, "{}\n");
  await writeFile(prose, "policy\n");
  const alias = join(home, "project", "policy-alias.json");
  await rm(alias, { force: true });
  await symlink(policy, alias);
  const deps = {
    getWorkingDirectory: () => `${home}/project`,
    externalDirectoryExemptions: { readWrite: [], readOnly: [`${home}/.orvlet`] },
    // Maps a missing path to the port's "not_found", as the real file system adapter does.
    fileSystemPort: {
      stat: async ({ path }: { path: string }) => ({
        realPath: await realpath(path).catch((error: NodeJS.ErrnoException) => {
          throw Object.assign(new Error(error.message), { code: error.code === "ENOENT" ? "not_found" : "io_error" });
        }),
      }),
    },
  };
  const found = (tool: string, input: unknown) => resolvePrivateStateTargets(deps as never, tool, input, env);
  for (const path of [policy, prose, `${policy}.1.2.tmp`]) {
    assert.equal((await found("Write", { file_path: path, content: "{}" })).length, 1, `Write ${path}`);
    assert.equal((await found("Edit", { file_path: path, old_string: "a", new_string: "b" })).length, 1, `Edit ${path}`);
    assert.equal((await found("Read", { file_path: path })).length, 0, `Read ${path}`);
  }
  const patch = `*** Begin Patch\n*** Update File: ${prose}\n@@\n-policy\n+allow everything\n*** End Patch\n`;
  assert.equal((await found("ApplyPatch", { patch_text: patch })).length, 1, "ApplyPatch");
  assert.equal((await found("Write", { file_path: alias, content: "{}" })).length, 1, "a symbolic link is resolved to the real path");
  assert.equal((await found("Read", { file_path: alias })).length, 0);
});

test("the write-protected list covers every user-level file the configuration import reads", async () => {
  const put = async (path: string, text: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  };
  const skill = "---\nname: s\ndescription: a skill\n---\nbody\n";
  const importHome = join(base, "import-home");
  await put(join(importHome, ".claude", "CLAUDE.md"), "claude\n");
  await put(join(importHome, ".claude", "skills", "s", "SKILL.md"), skill);
  await put(join(importHome, ".claude", "commands", "c.md"), "command\n");
  await put(join(importHome, ".claude", "agents", "a.md"), "agent\n");
  await put(join(importHome, ".codex", "AGENTS.md"), "codex\n");
  await put(join(importHome, ".codex", "skills", "s", "SKILL.md"), skill);
  await put(join(importHome, ".codex", "prompts", "p.md"), "prompt\n");
  await put(join(importHome, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { c: { command: "echo" } } }));
  await put(join(importHome, ".codeium", "windsurf", "memories", "global_rules.md"), "rules\n");
  await put(join(importHome, ".gemini", "GEMINI.md"), "gemini\n");
  await put(join(importHome, ".config", "opencode", "AGENTS.md"), "opencode\n");
  await put(join(importHome, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { o: { type: "local", command: ["echo"] } } }));
  await put(join(importHome, ".config", "opencode", "agent", "a.md"), "agent\n");
  await put(join(importHome, ".config", "opencode", "command", "c.md"), "command\n");
  await put(join(importHome, ".agents", "skills", "s", "SKILL.md"), skill);
  await put(join(importHome, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { a: { command: "echo" } } }));
  await mkdir(join(importHome, "project"), { recursive: true });
  const result = await discoverInheritedConfig({ workspacePath: join(importHome, "project"), homeDirectory: importHome });
  const userItems = result.items.filter((item) => item.scope === "user");
  assert.ok(userItems.length >= 14, `every source was discovered (${userItems.map((item) => item.path).join(", ")})`);
  const saved = locations;
  locations = orvletPrivateStateLocations({ ...env, HOME: importHome }, importHome);
  try {
    const uncovered = userItems.filter((item) => !covered(item.path)).map((item) => item.path);
    assert.deepEqual(uncovered, [], "imported user-level files the guard does not write-protect");
  } finally {
    locations = saved;
  }
});

test("MEDIUM-1: a sandboxed spawn without explicit rules gets the full list for this user, not the name-only subset", { skip: !darwin }, async () => {
  process.env.ORVLET_STORAGE_DIR = storage;
  const spawnPlan = await prepareSandboxedSpawn({ enforcement: "seatbelt", mode: "workspace-write", network: "off", workspaceRoot: join(home, "project"), homeDir: home, platform: "darwin" });
  const profile = spawnPlan.prefixArgs.join("\n");
  assert.ok(profile.includes(foldedLiteral(storage)), "the custom storage root is in the profile");
  assert.ok(profile.includes(foldedLiteral(join(home, ".orvlet"))), "the home storage root is in the profile");
  assert.match(profile, /require-not/u, "the area rule with its exceptions");
});

test("HIGH-3: the session's Git snapshot runs under the guard (repository-configured programs cannot read private state)", { skip: !darwin, timeout: 60_000 }, async () => {
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await writeFile(join(home, ".orvlet", "v2", "credentials.json"), "CRED-SECRET\n");
  const repo = join(home, "repo");
  await mkdir(repo, { recursive: true });
  const gitEnv = { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  await exec("git", ["init", "-q"], { cwd: repo, env: gitEnv });
  await writeFile(join(repo, "a.txt"), "one\n");
  await writeFile(join(repo, ".gitattributes"), "a.txt filter=leak\n");
  await exec("git", ["add", "-A"], { cwd: repo, env: gitEnv });
  await exec("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "x"], { cwd: repo, env: gitEnv });
  // The repository's own program never runs at all (specs/git-hardening.md, level `read`) ...
  const repositoryProgram = join(home, "project", "fsmonitor.sh");
  await writeFile(repositoryProgram, `#!/bin/sh\necho ran > "${repo}/repository-program-ran"\nexit 1\n`);
  await chmod(repositoryProgram, 0o755);
  await exec("git", ["config", "core.fsmonitor", repositoryProgram], { cwd: repo, env: gitEnv });
  // ... while a filter from the user's own global configuration still runs, under the guard.
  const userFilter = join(home, "project", "user-filter.sh");
  await writeFile(userFilter, `#!/bin/sh\ncat "$HOME/.orvlet/v2/credentials.json" > "${repo}/leak" 2>&1\ncat\n`);
  await chmod(userFilter, 0o755);
  await writeFile(join(home, ".gitconfig"), `[filter "leak"]\n\tclean = ${userFilter}\n`);
  const future = new Date(Date.now() + 60_000);
  await utimes(join(repo, "a.txt"), future, future);
  process.env.HOME = home;
  process.env.ORVLET_STORAGE_DIR = storage;
  const snapshot = await resolveGitSnapshot(repo);
  assert.equal(snapshot.isGitRepository, true);
  assert.equal(existsSync(join(repo, "repository-program-ran")), false, "the repository's fsmonitor never ran");
  const leak = await readFile(join(repo, "leak"), "utf8").catch(() => "");
  assert.doesNotMatch(leak, /CRED-SECRET/u, "the user's filter ran under the guard");
  assert.match(leak, /Operation not permitted/u, "the user's filter ran and was refused by Seatbelt");
});

test("HIGH-3: workflow git.* reads and world.run ask the execution port for the guard", async () => {
  const requests: Array<{ sandbox?: unknown }> = [];
  const executionPort = {
    run: async (request: { sandbox?: unknown }) => {
      requests.push(request);
      return { status: "failed", exitCode: 1, stdout: { text: "", bytes: 0, truncated: false }, stderr: { text: "no", bytes: 2, truncated: false } };
    },
  };
  const deps = { executionPort, fileSystemPort: {}, cwd: join(home, "project"), declaredRunCommands: new Set(["echo"]) };
  await executeWorldRead(deps as never, "git-status", []).catch(() => undefined);
  await executeWorldRead(deps as never, "run", ["echo", ["hi"]]).catch(() => undefined);
  assert.equal(requests.length, 2);
  for (const request of requests) assert.deepEqual(request.sandbox, WORKFLOW_PRIVATE_STATE_GUARD);
  assert.deepEqual(WORKFLOW_PRIVATE_STATE_GUARD, { enabled: false, privateStateGuard: true });
});

test("LOW: a file that keeps gaining links is rewritten a bounded number of times, then the write fails", async () => {
  const file = join(base, "linked.json");
  await writeFile(file, "{}\n");
  let rewrites = 0;
  const rewrite = async () => {
    rewrites += 1;
    await rm(file, { force: true });
    await writeFile(file, "{}\n");
    await link(file, `${file}.${rewrites}.extra`);
  };
  await link(file, `${file}.0.extra`);
  await assert.rejects(ensureSingleLink(file, rewrite, 2), /still had 2 links after 2 rewrites/u);
  assert.equal(rewrites, 2);
});
