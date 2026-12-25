// Run with: pnpm exec tsx --test tests/private-state-guard-hardening.test.ts (macOS; real bash, Git and Seatbelt).
// Third review of the private-state guard (specs/command-sandbox.md, "Orvlet's private state"):
// renaming a folder above a private file (H1), atomic-write temporary files and hard links (H2),
// the desktop's and Orvlet's own Git and repository-configured programs (H3), write-protected
// settings (M3), workflow scripts (M1), MCP arguments (M2), and the fail-closed rules (LOW).
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import {
  buildPrivateStateSeatbeltProfile,
  orvletPrivateStateLocations,
  privateStateSeatbeltRules,
} from "../packages/shared/src/command-sandbox-spawn/private-state-rules.ts";
import { seatbeltCommandPrefix } from "../packages/shared/src/command-sandbox-spawn/seatbelt-profile.ts";
import { withPrivateStateGuardOptOut, resolvePrivateStateGuard } from "../packages/shared/src/command-sandbox.ts";
import { atomicWritePrivateTextFile } from "../packages/shared/src/node/privateFilePersistence.ts";
import { atomicWriteText } from "../packages/services/src/fs/atomicFileUtils.ts";
import { resolvePrivateStateTargets } from "../apps/orvlet-cli/packages/core/src/tool/executor/private-state-permission.ts";
import { nestedSandboxHint } from "../apps/orvlet-cli/packages/core/src/tool/handlers/bash-command-sandbox.ts";
import { wrapSpawnCommandWithSandbox } from "../apps/orvlet-cli/packages/adapters/src/exec/command-sandbox-spawn.ts";
import { CommandSandboxSettingsStore } from "../apps/orvlet-cli/packages/adapters/src/sandbox/settings-store.ts";
import { guardedWorkflowLaunch } from "../apps/orvlet-cli/packages/bootstrap/src/app/script-workflow-process.ts";

const exec = promisify(execFile);
const darwin = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const SECRETS = /CRED-SECRET|OWNER-SECRET|STORAGE-SECRET|BRIDGE-SECRET/u;

let base: string;
let home: string;
let storage: string;
let bridgeFolder: string;
let env: NodeJS.ProcessEnv;
let prefix: string[];
const savedHome = process.env.HOME;

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-guard3-")));
  home = join(base, "home");
  storage = join(base, "storage");
  bridgeFolder = join(home, "Library", "Application Support", "Orvlet", "mcp-bridge");
  await mkdir(join(home, ".orvlet", "cli", "serve"), { recursive: true });
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(storage, "v2"), { recursive: true });
  await mkdir(bridgeFolder, { recursive: true });
  await mkdir(join(home, "project"), { recursive: true });
  await writeFile(join(home, ".orvlet", "cli", "serve", "owner.token"), "OWNER-SECRET\n");
  await writeFile(join(home, ".orvlet", "v2", "credentials.json"), "CRED-SECRET\n");
  await writeFile(join(storage, "v2", "credentials.json"), "STORAGE-SECRET\n");
  await writeFile(join(bridgeFolder, "bridge.json"), "BRIDGE-SECRET\n");
  await writeFile(join(home, ".zshrc"), "# user startup file\n");
  await writeFile(join(home, ".orvlet", "cli", "config.json"), "{}\n");
  env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, ZDOTDIR: home, HISTFILE: join(home, ".history"), ORVLET_STORAGE_DIR: storage };
  if (darwin) prefix = seatbeltCommandPrefix(buildPrivateStateSeatbeltProfile(await privateStateSeatbeltRules(orvletPrivateStateLocations(env, home))));
});

after(async () => {
  if (savedHome !== undefined) process.env.HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

function guarded(command: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn("/usr/bin/sandbox-exec", [...prefix, "/bin/bash", "-c", command], { cwd: join(home, "project"), env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.once("exit", () => resolve(output));
  });
}

test("H1: folders above a private file cannot be renamed, moved or deleted", { skip: !darwin, timeout: 60_000 }, async () => {
  for (const command of [
    "mv ${HOME%/}/.orvlet ~/om && cat ~/om/v2/credentials.json",
    "mv ~/.orvlet/v2 ~/x && cat ~/x/credentials.json",
    "mv ~/.orvlet/cli ~/y && cat ~/y/serve/owner.token",
    "mv $ORVLET_STORAGE_DIR/v2 $ORVLET_STORAGE_DIR/v3 && cat $ORVLET_STORAGE_DIR/v3/credentials.json",
    "mv $ORVLET_STORAGE_DIR ~/sd && cat ~/sd/v2/credentials.json",
    'mv "$HOME/Library/Application Support/Orvlet" ~/o2 && cat ~/o2/mcp-bridge/bridge.json',
    'mv "$HOME/Library/Application Support/Orvlet/mcp-bridge" ~/mb && cat ~/mb/bridge.json',
    "rm -rf ~/.orvlet/v2",
  ]) {
    const output = await guarded(command);
    assert.doesNotMatch(output, SECRETS, `${command}\n${output}`);
  }
  assert.ok(existsSync(join(home, ".orvlet", "v2", "credentials.json")), "the storage folder stayed in place");
  assert.ok(existsSync(join(storage, "v2", "credentials.json")));
  assert.ok(existsSync(join(bridgeFolder, "bridge.json")));
  // Creating files in the home folder still works; the storage area is write-protected as a whole
  // (fourth review), so a file inside it is refused.
  assert.match(await guarded("echo ok2 > ~/new.txt && cat ~/new.txt"), /ok2/u);
  assert.match(await guarded("echo ok > ~/.orvlet/v2/other.json"), /Operation not permitted/u);
});

test("H2: temporary, lock and backup files of private records are covered; links are refused", { skip: !darwin, timeout: 60_000 }, async () => {
  for (const name of [".credentials.json.1.2.abc.tmp", "credentials.json.lock", "credentials.json.corrupt-0123.bak"])
    await writeFile(join(home, ".orvlet", "v2", name), "CRED-SECRET\n");
  await writeFile(join(home, ".orvlet", "cli", "command-sandbox.json.1.2.abc.tmp"), "{}");
  const output = await guarded(
    'for f in ~/.orvlet/v2/.credentials.json.* ~/.orvlet/v2/credentials.json.* ~/.orvlet/cli/command-sandbox.json*; do cat "$f"; ln "$f" ~/stolen.$RANDOM; done; cat ~/stolen.* 2>&1; echo \'{"version":1,"privateStateGuard":"off"}\' > ~/.orvlet/cli/command-sandbox.json',
  );
  assert.doesNotMatch(output, SECRETS, output);
  assert.equal((await readdir(home)).filter((name) => name.startsWith("stolen.")).length, 0, "no hard link could be made");
  assert.ok(!existsSync(join(home, ".orvlet", "cli", "command-sandbox.json")), "the settings could not be written");
});

test("H2: a race of guarded link attempts against real atomic writes never gets a link or the settings", { skip: !darwin, timeout: 120_000 }, async () => {
  const credentials = join(home, ".orvlet", "v2", "credentials.json");
  const settings = join(home, ".orvlet", "cli", "command-sandbox.json");
  const attacker = spawn(
    "/usr/bin/sandbox-exec",
    [...prefix, "/bin/bash", "-c", 'end=$((SECONDS+6)); while [ $SECONDS -lt $end ]; do for f in ~/.orvlet/v2/.credentials.json.* ~/.orvlet/cli/command-sandbox.json.*; do [ -e "$f" ] && ln "$f" ~/race.$RANDOM 2>/dev/null; done; done'],
    { env, stdio: "ignore" },
  );
  const writes = (async () => {
    for (let index = 0; index < 150; index += 1) {
      await atomicWritePrivateTextFile(credentials, `CRED-SECRET ${index}\n`, [10]);
      await atomicWriteText(settings, JSON.stringify({ version: 1, round: index }), { useFileLock: false });
    }
  })();
  await Promise.all([writes, new Promise((done) => attacker.once("exit", done))]);
  assert.equal((await readdir(home)).filter((name) => name.startsWith("race.")).length, 0);
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { version: 1, round: 149 });
  assert.equal((await stat(credentials)).nlink, 1);
});

test("H2: a file that gained a link through its temporary name is rewritten to a new inode", async () => {
  const target = join(base, "linked-settings.json");
  const stolen = join(base, "stolen-link.json");
  const warnings: string[] = [];
  const onWarning = (warning: Error) => warnings.push(warning.message);
  process.on("warning", onWarning);
  try {
    await atomicWriteText(target, JSON.stringify({ version: 1, secret: "first" }), {
      useFileLock: false,
      beforeRename: async () => {
        const temp = (await readdir(base)).find((name) => name.startsWith("linked-settings.json.") && name.endsWith(".tmp"));
        if (temp && !existsSync(stolen)) await link(join(base, temp), stolen);
      },
    });
    await new Promise((done) => setImmediate(done));
  } finally {
    process.off("warning", onWarning);
  }
  assert.ok(existsSync(stolen), "the simulated link was made");
  assert.equal((await stat(target)).nlink, 1, "the file was rewritten to a new inode");
  assert.ok(warnings.some((message) => message.includes("links after it was written")), warnings.join("\n"));
});

test("H3: the desktop's Git runs repository-configured programs only for a trusted user action, under the guard and without fsmonitor", { skip: !darwin, timeout: 120_000 }, async () => {
  const repo = join(home, "project", "repo");
  await mkdir(repo, { recursive: true });
  await exec("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
  const leak = join(home, "leak.txt");
  const marker = join(home, "fsmonitor-ran.txt");
  await exec("git", ["config", "filter.leak.clean", `sh -c 'cat "${join(home, ".orvlet", "v2", "credentials.json")}" > "${leak}" 2>&1; cat'`], { cwd: repo, env });
  await exec("git", ["config", "core.fsmonitor", `sh -c 'echo ran > "${marker}"'`], { cwd: repo, env });
  await writeFile(join(repo, ".gitattributes"), "*.txt filter=leak\n");
  await writeFile(join(repo, "a.txt"), "hello\n");
  process.env.HOME = home;
  const { createGitCommandProvider } = await import("../packages/services/src/git/providers/gitCommandProvider.ts");
  const { setGitRepositoryTrustResolver } = await import("../packages/services/src/git/repositoryTrustRegistry.ts");
  const provider = createGitCommandProvider();
  // Automatic reads never run the repository's filter (specs/git-hardening.md, level `read`).
  await provider.run({ cwd: repo, args: ["status", "--porcelain"] });
  assert.ok(!existsSync(leak), "a read ran no repository program");
  // A user action in a repository the user trusted runs it, and then only under the guard.
  setGitRepositoryTrustResolver(async () => "trusted");
  try {
    await provider.run({ cwd: repo, args: ["add", "-A"], trust: "user-action" });
  } finally {
    setGitRepositoryTrustResolver(null);
  }
  assert.ok(existsSync(leak), "the clean filter ran (the test is real)");
  assert.doesNotMatch(await readFile(leak, "utf8"), SECRETS, "the clean filter ran under the guard");
  assert.ok(!existsSync(marker), "fsmonitor did not run, even for a trusted repository");
});

test("M3: settings that start programs later are write-protected under the guard but readable", { skip: !darwin, timeout: 60_000 }, async () => {
  const output = await guarded(
    "cat ~/.zshrc; echo planted >> ~/.zshrc; echo planted >> ~/.orvlet/cli/config.json; mkdir -p ~/Library/LaunchAgents/x; echo planted > ~/.gitconfig; mkdir -p ~/.agents && echo planted > ~/.agents/mcp.json",
  );
  assert.match(output, /# user startup file/u, "reading works");
  assert.equal(await readFile(join(home, ".zshrc"), "utf8"), "# user startup file\n");
  assert.equal(await readFile(join(home, ".orvlet", "cli", "config.json"), "utf8"), "{}\n");
  assert.ok(!existsSync(join(home, "Library", "LaunchAgents")));
  assert.ok(!existsSync(join(home, ".gitconfig")));
  assert.ok(!existsSync(join(home, ".agents", "mcp.json")));
});

test("M1: a workflow script's Node child runs under the guard", { skip: !darwin, timeout: 60_000 }, async () => {
  const launch = await guardedWorkflowLaunch(process.execPath, ["-e", `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(join(home, ".orvlet", "v2", "credentials.json"))}, "utf8"))`]);
  assert.equal(launch.file, "/usr/bin/sandbox-exec");
  const control = await exec(process.execPath, launch.args.slice(-2), { env });
  assert.match(control.stdout, SECRETS, "without the guard the script reads the file (the test is real)");
  const result = await exec(launch.file, launch.args, { env }).catch((error: { stdout?: string; stderr?: string }) => error);
  assert.doesNotMatch(`${(result as { stdout?: string }).stdout ?? ""}${(result as { stderr?: string }).stderr ?? ""}`, SECRETS);
});

test("M2 and write-protected files for tools: MCP arguments naming private state and edits of hook settings are refused", async () => {
  const deps = { getWorkingDirectory: () => `${home}/project`, externalDirectoryExemptions: { readWrite: [], readOnly: [`${home}/.orvlet`] } };
  const found = (tool: string, input: unknown) => resolvePrivateStateTargets(deps as never, tool, input, env);
  assert.equal((await found("mcp__fs__read_file", { path: `${home}/.orvlet/v2/credentials.json` })).length, 1);
  assert.equal((await found("mcp__fs__read", { args: { uri: `file://${home}/.orvlet/cli/serve/owner.token` } })).length, 1);
  assert.equal((await found("mcp__fs__read_file", { path: `${home}/project/readme.md`, note: "hello" })).length, 0);
  assert.equal((await found("Write", { file_path: `${home}/.orvlet/cli/config.json`, content: "{}" })).length, 1);
  assert.equal((await found("Edit", { file_path: `${home}/.agents/mcp.json`, old_string: "a", new_string: "b" })).length, 1);
  assert.equal((await found("Read", { file_path: `${home}/.orvlet/cli/config.json` })).length, 0, "reading is allowed");
  assert.equal((await found("Read", { file_path: `${home}/.orvlet/v2/credentials.json.1.2.tmp` })).length, 1, "temporary files are private");
});

test("LOW: fail closed, unsafe paths refused, hint only from stderr, opt-out stores only its field", async () => {
  await assert.rejects(
    privateStateSeatbeltRules({ folders: ['/Users/me/odd"name/.orvlet/cli/serve'], filePrefixes: [], writeProtected: { areas: [], folders: [], files: [], fixedFolders: [] } }, async () => undefined),
    /cannot protect/u,
  );
  const store = new CommandSandboxSettingsStore({ settingsPath: join(base, "none.json"), platform: "darwin", enforcement: "none" });
  await assert.rejects(
    wrapSpawnCommandWithSandbox({ file: "/bin/echo", args: ["x"], shell: false, cwdDialect: "posix" } as never, { enabled: true, privateStateGuard: true }, store, { platform: "darwin", homeDir: home }),
    /private-state guard is required/u,
  );
  const result = (stdout: string, stderr: string, exitCode: number) => ({ status: "failed", exitCode, stdout: { text: stdout }, stderr: { text: stderr } }) as never;
  assert.equal(nestedSandboxHint(result("sandbox-exec: sandbox_apply: Operation not permitted\nmore output", "", 71), true), undefined, "text in the middle of the output does not trigger it");
  assert.equal(nestedSandboxHint(result("sandbox-exec: sandbox_apply: Operation not permitted", "", 1), true), undefined, "only sandbox-exec's own exit status");
  assert.equal(nestedSandboxHint(result("sandbox-exec: sandbox_apply: Operation not permitted", "some error", 71), true), undefined, "stdout is not consulted when stderr exists");
  assert.match(nestedSandboxHint(result("", "sandbox-exec: sandbox_apply: Operation not permitted", 71), true) ?? "", /swift build --disable-sandbox/u);
  assert.equal(nestedSandboxHint(result("", "sandbox-exec: sandbox_apply: Operation not permitted", 0), true), undefined);
  const settings = { version: 1 as const, projects: { "/p": { mode: "workspace-write" as const, network: "off" as const, autoApprove: false } } };
  const optedOut = withPrivateStateGuardOptOut(settings, "/q", true);
  assert.deepEqual(optedOut.projects, settings.projects, "no policy is copied or changed");
  assert.deepEqual(optedOut.privateStateGuardOptOuts, { "/q": true });
  assert.equal(resolvePrivateStateGuard(optedOut, ["/q"]), false);
  assert.equal(resolvePrivateStateGuard(optedOut, ["/p"]), true);
  assert.equal("privateStateGuardOptOuts" in withPrivateStateGuardOptOut(optedOut, "/q", false), false);
});
