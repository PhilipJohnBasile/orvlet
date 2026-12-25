// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/*.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_COMMAND_SANDBOX_POLICY,
  parseCommandSandboxSettingsText,
  resolveCommandSandboxPolicy,
  serializeCommandSandboxSettings,
  withCommandSandboxDefaultPolicy,
  withCommandSandboxProjectPolicy,
} from "@orvlet/shared/command-sandbox";
import { buildBubblewrapArgs } from "../../src/sandbox/bubblewrap-args.ts";
import { planCommandSandboxPaths, resolveGitDirectories } from "../../src/sandbox/sandbox-paths.ts";
import { buildSeatbeltProfile, seatbeltCommandPrefix } from "../../src/sandbox/seatbelt-profile.ts";
import { ORVLET_PRIVATE_STATE_DENY_RULES } from "@orvlet/shared/command-sandbox-spawn";
import { CommandSandboxSettingsStore } from "../../src/sandbox/settings-store.ts";

const PATHS = {
  writableRoots: ["/private/tmp", "/Users/u/project"],
  protectedSubpaths: ["/Users/u/project/.git/hooks"],
  protectedLiterals: ["/Users/u/project/.git/config"],
};

test("settings: empty text is the empty settings; invalid JSON and schema errors are reported", () => {
  assert.deepEqual(parseCommandSandboxSettingsText(undefined), {
    ok: true,
    settings: { version: 1 },
  });
  const badJson = parseCommandSandboxSettingsText("{");
  assert.equal(badJson.ok, false);
  const badMode = parseCommandSandboxSettingsText(
    JSON.stringify({ version: 1, default: { mode: "everything" } }),
  );
  assert.equal(badMode.ok, false);
  if (!badMode.ok) assert.match(badMode.error, /default\.mode/u);
  const unknownKey = parseCommandSandboxSettingsText(JSON.stringify({ version: 1, extra: true }));
  assert.equal(unknownKey.ok, false, "unknown keys are rejected (strict)");
});

test("settings: project beats default beats builtin; network and autoApprove default safely", () => {
  const parsed = parseCommandSandboxSettingsText(
    JSON.stringify({
      version: 1,
      default: { mode: "read-only" },
      projects: { "/work/a": { mode: "workspace-write", network: "off", autoApprove: true } },
    }),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.settings.default, { mode: "read-only", network: "on", autoApprove: false });
  const project = resolveCommandSandboxPolicy(parsed.settings, ["/work/a"]);
  assert.equal(project.source, "project");
  assert.equal(project.policy.mode, "workspace-write");
  const other = resolveCommandSandboxPolicy(parsed.settings, ["/work/b"]);
  assert.equal(other.source, "default");
  assert.equal(other.policy.mode, "read-only");
  assert.deepEqual(resolveCommandSandboxPolicy(undefined, ["/x"]), {
    policy: DEFAULT_COMMAND_SANDBOX_POLICY,
    source: "builtin",
  });
  assert.equal(DEFAULT_COMMAND_SANDBOX_POLICY.mode, "full-access");
  assert.equal(DEFAULT_COMMAND_SANDBOX_POLICY.autoApprove, false);
});

test("settings: project/default updates round-trip and removal cleans up", () => {
  let settings = withCommandSandboxProjectPolicy({ version: 1 }, "ssh://h/p", {
    mode: "workspace-write",
    network: "on",
    autoApprove: false,
  });
  settings = withCommandSandboxDefaultPolicy(settings, { mode: "read-only", network: "off", autoApprove: false });
  const text = serializeCommandSandboxSettings(settings);
  const reparsed = parseCommandSandboxSettingsText(text);
  assert.equal(reparsed.ok, true);
  if (reparsed.ok) assert.deepEqual(reparsed.settings, settings);
  settings = withCommandSandboxProjectPolicy(settings, "ssh://h/p", null);
  assert.equal(settings.projects, undefined);
  settings = withCommandSandboxDefaultPolicy(settings, null);
  assert.deepEqual(settings, { version: 1 });
});

test("seatbelt profile snapshot: workspace write, network off", () => {
  const profile = buildSeatbeltProfile({ mode: "workspace-write", network: "off", paths: PATHS, privateStateRules: ORVLET_PRIVATE_STATE_DENY_RULES });
  assert.equal(
    profile.profile,
    [
      "(version 1)",
      "; Orvlet command sandbox: mode workspace-write, network off",
      "(deny default)",
      "(allow process-exec)",
      "(allow process-fork)",
      "(allow signal (target same-sandbox))",
      "(allow process-info* (target same-sandbox))",
      "(allow file-read*)",
      '(allow file-ioctl (regex #"^/dev/"))',
      "(allow pseudo-tty)",
      "(allow sysctl-read)",
      "(allow ipc-posix-shm*)",
      "(allow ipc-posix-sem*)",
      '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership") (global-name "com.apple.system.notification_center") (global-name "com.apple.system.logger") (global-name "com.apple.logd") (global-name "com.apple.diagnosticd") (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.FSEvents") (global-name "com.apple.system.DirectoryService.libinfo_v1"))',
      '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/[0-9]+$"))',
      '(allow file-write* (subpath (param "WRITABLE_ROOT_0")) (subpath (param "WRITABLE_ROOT_1")))',
      '(deny file-write* (subpath (param "PROTECTED_SUBPATH_0")) (literal (param "PROTECTED_FILE_0")))',
      '(deny file-read* file-write* (regex #"/run/provider-hosts(/|$)"))',
      '(deny network-outbound (remote unix-socket (path-regex #"/run/provider-hosts(/|$)")))',
      '(deny file-read* file-write* (regex #"/orvlet-provider-[0-9a-f]+(/|$)"))',
      '(deny network-outbound (remote unix-socket (path-regex #"/orvlet-provider-[0-9a-f]+(/|$)")))',
      ...ORVLET_PRIVATE_STATE_DENY_RULES,
      '(deny file-read* file-write* (regex #"/orvlet-th-[0-9]+-[0-9a-f]+(/|$)"))',
      '(deny network-outbound (remote unix-socket (path-regex #"/orvlet-th-[0-9]+-[0-9a-f]+(/|$)")))',
      "",
    ].join("\n"),
  );
  assert.deepEqual(profile.parameters, [
    ["WRITABLE_ROOT_0", "/private/tmp"],
    ["WRITABLE_ROOT_1", "/Users/u/project"],
    ["PROTECTED_SUBPATH_0", "/Users/u/project/.git/hooks"],
    ["PROTECTED_FILE_0", "/Users/u/project/.git/config"],
  ]);
  assert.deepEqual(seatbeltCommandPrefix(profile).slice(2), [
    "-D",
    "WRITABLE_ROOT_0=/private/tmp",
    "-D",
    "WRITABLE_ROOT_1=/Users/u/project",
    "-D",
    "PROTECTED_SUBPATH_0=/Users/u/project/.git/hooks",
    "-D",
    "PROTECTED_FILE_0=/Users/u/project/.git/config",
  ]);
  assert.doesNotMatch(profile.profile, /\(allow network|system-socket|launchservices|appleevents/iu);
});

test("seatbelt profile snapshot: read only, network on", () => {
  const profile = buildSeatbeltProfile({
    mode: "read-only",
    network: "on",
    paths: { writableRoots: ["/private/tmp"], protectedSubpaths: [], protectedLiterals: [] },
    privateStateRules: ORVLET_PRIVATE_STATE_DENY_RULES,
  });
  const allLines = profile.profile.trimEnd().split("\n");
  // The terminal host folder is denied last, after every allow (specs/persistent-terminals.md).
  assert.match(allLines.at(-2)!, /^\(deny file-read\* file-write\* \(regex #"\/orvlet-th-/u);
  assert.match(allLines.at(-1)!, /^\(deny network-outbound \(remote unix-socket \(path-regex #"\/orvlet-th-/u);
  // Orvlet's private state is denied just before it (specs/tool-approvals.md), and kept provider
  // host folders before that (specs/persistent-provider-hosts.md).
  const privateCount = ORVLET_PRIVATE_STATE_DENY_RULES.length;
  assert.deepEqual(allLines.slice(-2 - privateCount, -2), [...ORVLET_PRIVATE_STATE_DENY_RULES]);
  assert.match(allLines.at(-6 - privateCount)!, /^\(deny file-read\* file-write\* \(regex #"\/run\/provider-hosts/u);
  assert.match(allLines.at(-3 - privateCount)!, /^\(deny network-outbound \(remote unix-socket \(path-regex #"\/orvlet-provider-/u);
  const lines = allLines.slice(0, -6 - privateCount);
  assert.equal(lines[1], "; Orvlet command sandbox: mode read-only, network on");
  assert.equal(lines.at(-3), "(allow network*)");
  assert.equal(lines.at(-2), "(allow system-socket)");
  assert.match(lines.at(-1)!, /^\(allow mach-lookup \(global-name "com\.apple\.dnssd\.service"\)/u);
  assert.equal(lines.filter((line) => line.startsWith("(deny file-write*")).length, 0);
  assert.deepEqual(profile.parameters, [["WRITABLE_ROOT_0", "/private/tmp"]]);
});

test("bubblewrap arguments", () => {
  assert.deepEqual(buildBubblewrapArgs({ network: "off", paths: PATHS }), [
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--bind-try", "/private/tmp", "/private/tmp",
    "--bind-try", "/Users/u/project", "/Users/u/project",
    "--ro-bind-try", "/Users/u/project/.git/hooks", "/Users/u/project/.git/hooks",
    "--ro-bind-try", "/Users/u/project/.git/config", "/Users/u/project/.git/config",
    "--unshare-net",
    "--die-with-parent", "--new-session", "--",
  ]);
  assert.equal(buildBubblewrapArgs({ network: "on", paths: PATHS }).includes("--unshare-net"), false);
});

test("path plan: read only writes temp only; workspace write adds root, git dirs and caches", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-sbx-plan-"));
  try {
    const home = join(base, "home");
    const ws = join(base, "ws");
    await mkdir(join(ws, ".git", "hooks"), { recursive: true });
    await mkdir(home, { recursive: true });
    const readOnly = await planCommandSandboxPaths({ mode: "read-only", workspaceRoot: ws, homeDir: home, platform: "darwin" });
    assert.ok(readOnly.writableRoots.every((root) => !root.includes("/ws")), "read only never includes the workspace");
    assert.ok(readOnly.writableRoots.includes("/private/tmp"));
    const write = await planCommandSandboxPaths({ mode: "workspace-write", workspaceRoot: ws, homeDir: home, platform: "darwin" });
    const realWs = write.writableRoots.find((root) => root.endsWith("/ws"));
    assert.ok(realWs, "workspace root is writable");
    assert.ok(write.writableRoots.includes(`${realWs}/.git`));
    assert.ok(write.writableRoots.some((root) => root.endsWith("/home/.npm")));
    assert.ok(write.writableRoots.some((root) => root.endsWith("/home/Library/Caches")));
    assert.ok(!write.writableRoots.some((root) => root.endsWith("/home")), "home itself is not writable");
    assert.deepEqual(write.protectedSubpaths, [`${realWs}/.git/hooks`]);
    assert.deepEqual(write.protectedLiterals, [`${realWs}/.git/config`]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("git directories: a worktree .git file adds its git dir and common dir", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-sbx-git-"));
  try {
    const main = join(base, "main");
    const gitDir = join(main, ".git", "worktrees", "wt");
    await mkdir(gitDir, { recursive: true });
    await writeFile(join(gitDir, "commondir"), "../..\n");
    const wt = join(base, "wt");
    await mkdir(wt);
    await writeFile(join(wt, ".git"), `gitdir: ${gitDir}\n`);
    const dirs = await resolveGitDirectories(wt);
    assert.equal(dirs.writable.length, 2);
    assert.ok(dirs.writable[0]!.endsWith("/main/.git/worktrees/wt"));
    assert.ok(dirs.writable[1]!.endsWith("/main/.git"));
    assert.ok(dirs.protectedSubpaths.some((path) => path.endsWith("/main/.git/hooks")));
    assert.ok(dirs.protectedLiterals.some((path) => path.endsWith("/main/.git/config")));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("settings store: resolves by identity or path, reloads on change, and fails to no sandbox on an invalid file", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-sbx-store-"));
  try {
    const file = join(base, "command-sandbox.json");
    const ws = join(base, "ws");
    await mkdir(ws);
    const store = new CommandSandboxSettingsStore({ settingsPath: file, enforcement: "seatbelt" });
    const none = await store.resolve({ workspaceRoot: ws });
    assert.equal(none.enforced, false);
    assert.equal(none.source, "builtin");

    await writeFile(
      file,
      JSON.stringify({ version: 1, projects: { [ws]: { mode: "workspace-write", autoApprove: true } } }),
    );
    const local = await store.resolve({ workspaceRoot: ws });
    assert.equal(local.enforced, true);
    assert.equal(local.policy.autoApprove, true);
    assert.equal(local.source, "project");

    const remote = await store.resolve({ workspaceRoot: ws, workspaceIdentity: "ssh://host/other" });
    assert.equal(remote.source, "builtin", "a path never matches a different remote identity");

    await writeFile(file, "{ not json");
    const future = new Date(Date.now() + 5_000);
    await utimes(file, future, future);
    const broken = await store.resolve({ workspaceRoot: ws });
    assert.equal(broken.enforced, false);
    assert.equal(broken.policy.mode, "full-access");
    assert.match(broken.settingsError ?? "", /not valid JSON/u);

    const unsupported = new CommandSandboxSettingsStore({ settingsPath: file, enforcement: "none" });
    await writeFile(file, JSON.stringify({ version: 1, default: { mode: "read-only" } }));
    const unenforced = await unsupported.resolve({ workspaceRoot: ws });
    assert.equal(unenforced.policy.mode, "read-only");
    assert.equal(unenforced.enforced, false, "never reported as enforced when the platform cannot");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
