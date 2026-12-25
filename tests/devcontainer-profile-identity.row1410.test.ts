import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { buildRemoteWorkspaceIdentity, type SSHConnectOptions } from "../packages/shared/src/index.ts";
import type { IRemoteBackend, StdioStream } from "../packages/server/src/remote/backend.ts";
import { createCloseEventController } from "../packages/server/src/remote/closeEvent.ts";
import { DevContainerBackend } from "../packages/server/src/remote/devcontainer-backend.ts";
import { createProfileIdentity, resolveDevContainerProfile, type DevContainerHostIdentity } from "../packages/server/src/remote/devcontainer-profile.ts";

const workspaceFolder = "/srv/project";
const configPath = workspaceFolder + "/.devcontainer/devcontainer.json";
const paths = { workspaceFolder, configPath };
const ssh: SSHConnectOptions = { kind: "ssh", host: "build.example", username: "alice" };
const hostIdentity = (target: SSHConnectOptions = ssh): DevContainerHostIdentity => ({ kind: "ssh", sshTarget: target });
const profile = (target: SSHConnectOptions = ssh) => createProfileIdentity({ hostIdentity: hostIdentity(target), ...paths });
const legacy = (host: DevContainerHostIdentity, config = paths) => createHash("sha256").update(JSON.stringify({ hostIdentity: host, workspaceFolder: config.workspaceFolder, configPath: config.configPath })).digest("hex");
const equivalent: Array<[string, SSHConnectOptions]> = [
  ["explicit default port", { ...ssh, port: 22 }],
  ["DNS case", { ...ssh, host: "BUILD.Example" }],
  ["host and user whitespace", { ...ssh, host: " build.example ", username: " alice " }],
  ["connection alias", { ...ssh, sshConfigAlias: "my-build-box" }],
  ["top-level authentication choice", { ...ssh, privateKeyPath: "/fixture/rotated-key", password: "fixture-only", privateKeyPassphrase: "fixture-only" }],
  ["jump-host credential choice", { ...ssh, jumpHosts: [{ host: "bastion.example", username: "relay", privateKeyPath: "/fixture/new-key" }] }],
  ["jump routing", { ...ssh, jumpHosts: [{ host: "other-bastion.example", username: "relay", port: 2200 }] }],
  ["property insertion order", { username: "alice", host: "build.example", kind: "ssh" }],
];
for (const [name, other] of equivalent) {
  test(`canonical profile preserves equivalent ${name}`, () => {
    assert.equal(buildRemoteWorkspaceIdentity("/", ssh), buildRemoteWorkspaceIdentity("/", other));
    assert.equal(profile(), profile(other));
  });
}
for (const [name, target] of [
  ["different host", { ...ssh, host: "other.example" }],
  ["non-default port", { ...ssh, port: 2222 }],
  ["different user", { ...ssh, username: "bob" }],
  ["username case", { ...ssh, username: "Alice" }],
] as const) test(`canonical profile preserves ${name} distinction`, () => assert.notEqual(profile(), profile(target)));
for (const [name, config] of [
  ["workspace", { ...paths, workspaceFolder: "/srv/other" }],
  ["workspace case", { ...paths, workspaceFolder: "/srv/Project" }],
  ["config", { ...paths, configPath: "/srv/project/.devcontainer.json" }],
  ["config case", { ...paths, configPath: "/srv/project/.devcontainer/Devcontainer.json" }],
  ["delimiter-bearing path", { ...paths, workspaceFolder: "/srv/project:config=/other" }],
] as const) test(`canonical profile preserves ${name} distinction`, () => assert.notEqual(profile(), createProfileIdentity({ hostIdentity: hostIdentity(), ...config })));
test("local profile hash keeps its historical format and remains separate from SSH", () => {
  const local: DevContainerHostIdentity = { kind: "local" };
  const identity = createProfileIdentity({ hostIdentity: local, ...paths });
  assert.equal(identity, legacy(local));
  assert.notEqual(identity, profile());
});
test("missing SSH authority fails instead of becoming a local profile", () => {
  assert.throws(() => createProfileIdentity({ hostIdentity: { kind: "ssh" }, ...paths }), /requires an SSH target/u);
});

// Executes only the production profile-resolution POSIX script against a disposable local HOME.
// The official CLI responses are in memory; no SSH, Docker, container or application is launched.
class ProfileHost implements IRemoteBackend {
  readonly commands: string[] = [];
  disposed = false;
  executablePath = process.env.PATH;
  constructor(readonly home: string) {}
  async detect() { return { platform: "linux", arch: "x64" }; }
  async exists(path: string) { return path === configPath; }
  async upload() { throw new Error("No upload in this profile test"); }
  async readFile() { throw new Error("No remote read in this profile test"); }
  dispose() { this.disposed = true; }
  async exec(command: string): Promise<StdioStream> {
    this.commands.push(command);
    if (command === "command -v devcontainer >/dev/null 2>&1") return completed("");
    if (command.startsWith("devcontainer up ")) return completed(JSON.stringify({ outcome: "success", containerId: "fixture-container", remoteWorkspaceFolder: "/workspaces/project" }));
    const child = spawn("/bin/sh", ["-c", command], { env: { PATH: this.executablePath, HOME: this.home }, stdio: ["pipe", "pipe", "pipe"] });
    const close = createCloseEventController();
    child.once("error", () => close.fire(1));
    child.once("close", (code) => close.fire(code ?? 1));
    return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, onClose: close.event };
  }
}
function completed(output: string): StdioStream {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const close = createCloseEventController();
  setImmediate(() => { stdout.end(output); stderr.end(); close.fire(0); });
  return { stdin, stdout, stderr, onClose: close.event };
}
async function setup(t: { after: (callback: () => Promise<void>) => void }) {
  const home = await mkdtemp(join(tmpdir(), "row1410-profile-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, ".orvlet/devcontainers");
  const aliases = join(root, ".profile-aliases");
  const host = new ProfileHost(home);
  const resolve = (target: SSHConnectOptions = ssh) => resolveDevContainerProfile(host, paths, { hostIdentity: hostIdentity(target) });
  const seed = async (id: string, content = "fixture retained data") => {
    await mkdir(join(root, id), { recursive: true });
    await writeFile(join(root, id, "preserved.txt"), content);
  };
  const alias = async (owner: string, selected: string) => {
    await mkdir(aliases, { recursive: true });
    await writeFile(join(aliases, owner + ".profile"), selected + "\n");
  };
  const unlocked = async () => assert.equal(await access(join(root, ".profile-resolution-lock")).then(() => true, () => false), false);
  return { home, root, aliases, host, resolve, seed, alias, unlocked };
}

test("fresh SSH profile registers one owner and equivalent reconnects retain the same data", async (t) => {
  const f = await setup(t);
  const first = await f.resolve();
  assert.equal(first.identity, profile());
  await writeFile(join(first.profilePath, "preserved.txt"), "fresh profile survives reconnect");
  for (const [, target] of equivalent) assert.deepEqual(await f.resolve(target), first);
  assert.equal(await readFile(join(first.profilePath, "preserved.txt"), "utf8"), "fresh profile survives reconnect");
  assert.equal(await readFile(join(f.aliases, profile() + ".profile"), "utf8"), first.identity + "\n");
  assert.equal((await stat(join(f.aliases, profile() + ".profile"))).mode & 0o777, 0o600);
  await f.unlocked();
});
test("exact legacy profile is adopted without changing the profile path or CLI id label", async (t) => {
  const f = await setup(t);
  const oldTarget = { ...ssh, host: "BUILD.example", port: 22, jumpHosts: [{ host: "bastion.example", username: "relay", privateKeyPath: "/fixture/old-key" }] };
  // Match createRemoteBackend's historical snapshot field order and sanitized target shape.
  const oldIdentity: DevContainerHostIdentity = { kind: "ssh", sshTarget: {
    host: oldTarget.host, port: oldTarget.port, username: oldTarget.username,
    sshConfigAlias: oldTarget.sshConfigAlias, jumpHosts: oldTarget.jumpHosts,
  } };
  const oldKey = legacy(oldIdentity);
  await f.seed(oldKey);
  const backend = await DevContainerBackend.start({ host: f.host, ...paths, hostIdentity: oldIdentity });
  assert.equal(backend.profileKey, oldKey);
  const up = f.host.commands.find((command) => command.startsWith("devcontainer up "))!;
  assert.ok(up.includes(`orvlet.devcontainer-profile=${oldKey}`));
  assert.ok(up.includes(`source=${join(f.root, oldKey)},target=/orvlet-profile`));
  assert.notEqual(oldKey, profile(oldTarget));
  assert.deepEqual(await f.resolve({ ...ssh, jumpHosts: [{ host: "bastion.example", username: "relay", privateKeyPath: "/fixture/rotated-key" }] }), { identity: oldKey, profilePath: join(f.root, oldKey) });
  assert.equal(await readFile(join(f.root, oldKey, "preserved.txt"), "utf8"), "fixture retained data");
  assert.equal(await access(join(f.root, profile())).then(() => true, () => false), false, "adoption creates no competing fresh profile");
  await f.unlocked();
});
test("multiple unassigned legacy profiles refuse before up and retain both payloads", async (t) => {
  const f = await setup(t);
  const first = legacy(hostIdentity());
  const second = legacy(hostIdentity({ ...ssh, port: 22 }));
  await f.seed(first, "first legacy profile"); await f.seed(second, "second legacy profile");
  await assert.rejects(DevContainerBackend.start({ host: f.host, ...paths, hostIdentity: hostIdentity() }), /Explicit profile selection or migration/u);
  assert.equal(f.host.commands.some((command) => command.startsWith("devcontainer up ")), false);
  assert.equal(await readFile(join(f.root, first, "preserved.txt"), "utf8"), "first legacy profile");
  assert.equal(await readFile(join(f.root, second, "preserved.txt"), "utf8"), "second legacy profile");
  assert.deepEqual(await readdir(f.aliases), []);
  assert.equal(f.host.disposed, true);
  await f.unlocked();
});
test("a single unknown opaque profile never causes a guessed association or a fresh profile", async (t) => {
  const f = await setup(t); const unknown = "a".repeat(64);
  await f.seed(unknown);
  await assert.rejects(f.resolve(), /Unidentified profiles can also block a new SSH workspace/u);
  assert.equal(await readFile(join(f.root, unknown, "preserved.txt"), "utf8"), "fixture retained data");
  assert.deepEqual((await readdir(f.root)).filter((name) => /^[a-f0-9]{64}$/u.test(name)), [unknown]);
  await f.unlocked();
});
test("canonical plus distinct legacy directories are ambiguous even when one is empty", async (t) => {
  const f = await setup(t);
  await f.seed(legacy(hostIdentity())); await mkdir(join(f.root, profile()));
  await assert.rejects(f.resolve(), /Explicit profile selection or migration/u);
  await f.unlocked();
});
test("directory created before alias publication is recovered without replacing its data", async (t) => {
  const f = await setup(t); await f.seed(profile());
  const value = await f.resolve();
  assert.equal(value.identity, profile());
  assert.equal(await readFile(join(value.profilePath, "preserved.txt"), "utf8"), "fixture retained data");
  await f.unlocked();
});
test("dangling alias fails without recreating the missing profile", async (t) => {
  const f = await setup(t); const missing = "b".repeat(64);
  await f.alias(profile(), missing);
  await assert.rejects(f.resolve(), /Explicit profile selection or migration/u);
  assert.equal(await access(join(f.root, missing)).then(() => true, () => false), false);
  await f.unlocked();
});
test("duplicate canonical owners of one selected profile fail closed", async (t) => {
  const f = await setup(t); const selected = legacy(hostIdentity());
  await f.seed(selected); await f.alias(profile(), selected); await f.alias("c".repeat(64), selected);
  await assert.rejects(f.resolve(), /Explicit profile selection or migration/u);
  assert.equal(await readFile(join(f.root, selected, "preserved.txt"), "utf8"), "fixture retained data");
  await f.unlocked();
});
for (const kind of ["alias", "profile"] as const) test(`symlinked ${kind} refuses without following it`, async (t) => {
  const f = await setup(t); const outside = join(f.home, "outside");
  await mkdir(outside); await mkdir(f.aliases, { recursive: true });
  await writeFile(join(outside, "data"), "untouched");
  if (kind === "profile") await symlink(outside, join(f.root, profile()));
  else await symlink(join(outside, "data"), join(f.aliases, profile() + ".profile"));
  await assert.rejects(f.resolve(), /Explicit profile selection or migration/u);
  assert.equal(await readFile(join(outside, "data"), "utf8"), "untouched");
  await f.unlocked();
});
test("busy root lock refuses promptly without deleting another operation's lock", async (t) => {
  const f = await setup(t); const lock = join(f.root, ".profile-resolution-lock");
  await mkdir(lock, { recursive: true });
  await assert.rejects(f.resolve(), /already in progress/u);
  assert.equal((await stat(lock)).isDirectory(), true);
});
test("alias publication failure releases the lock and leaves legacy data recoverable", async (t) => {
  const f = await setup(t); const old = legacy(hostIdentity()); await f.seed(old);
  const tools = join(f.home, "fault-tools"); await mkdir(tools);
  await writeFile(join(tools, "mktemp"), "#!/bin/sh\nexit 23\n");
  await chmod(join(tools, "mktemp"), 0o755);
  f.host.executablePath = `${tools}:${process.env.PATH}`;
  await assert.rejects(f.resolve(), /exit code 23/u);
  await f.unlocked();
  assert.deepEqual(await readdir(f.aliases), []);
  assert.equal(await readFile(join(f.root, old, "preserved.txt"), "utf8"), "fixture retained data");
  f.host.executablePath = process.env.PATH;
  assert.equal((await f.resolve()).identity, old);
});
test("local registration preserves the old hash and allows a fresh SSH profile on the same host", async (t) => {
  const f = await setup(t); const local: DevContainerHostIdentity = { kind: "local" };
  const localKey = legacy(local); await f.seed(localKey, "existing local profile");
  const result = await resolveDevContainerProfile(f.host, paths, { hostIdentity: local, localDataBaseDir: f.home });
  assert.equal(result.identity, localKey);
  assert.equal(await readFile(join(result.profilePath, "preserved.txt"), "utf8"), "existing local profile");
  const remote = await f.resolve(); assert.notEqual(remote.identity, localKey);
  assert.equal((await readdir(f.aliases)).length, 2);
  await f.unlocked();
});
test("registered other-workspace ownership allows a new independent SSH profile", async (t) => {
  const f = await setup(t); const other = profile({ ...ssh, username: "bob" });
  await f.seed(other); await f.alias(other, other);
  assert.equal((await f.resolve()).identity, profile());
  assert.equal(await readFile(join(f.root, other, "preserved.txt"), "utf8"), "fixture retained data");
});
test("malformed shell results fail runtime validation", async () => {
  for (const output of ["", "OK\ninvalid\n/path", `OK\n${profile()}\n/other/profile`, `OK\n${profile()}\n/x/.orvlet/devcontainers/${profile()}\nextra`]) {
    const host = new ProfileHost("/unused"); host.exec = async () => completed(output);
    await assert.rejects(resolveDevContainerProfile(host, paths, { hostIdentity: hostIdentity() }), /invalid Dev Container profile resolution/u);
  }
});
test("cancellation prevents profile resolution commands", async () => {
  const host = new ProfileHost("/unused"); const controller = new AbortController(); controller.abort();
  await assert.rejects(resolveDevContainerProfile(host, paths, { hostIdentity: hostIdentity(), signal: controller.signal }), /canceled/u);
  assert.deepEqual(host.commands, []);
});


async function seedRegisteredProfiles(
  f: Awaited<ReturnType<typeof setup>>,
  count: number,
  first = createProfileIdentity({ hostIdentity: hostIdentity({ ...ssh, username: "registered" }), ...paths }),
) {
  const keys = Array.from({ length: count }, (_, index) => index === 0
    ? first
    : createHash("sha256").update(`row1410-registered-${index}`).digest("hex"));
  await Promise.all(keys.map(async (key) => { await f.seed(key); await f.alias(key, key); }));
  return keys;
}

test("registration at 511 aliases publishes exactly the 512th and reconnects retain it", async (t) => {
  const f = await setup(t);
  await seedRegisteredProfiles(f, 511);
  const first = await f.resolve();
  assert.equal(first.identity, profile());
  assert.equal((await readdir(f.aliases)).length, 512);
  await writeFile(join(first.profilePath, "preserved.txt"), "boundary owner data");
  assert.deepEqual(await f.resolve({ ...ssh, port: 22, host: "BUILD.EXAMPLE" }), first);
  assert.equal(await readFile(join(first.profilePath, "preserved.txt"), "utf8"), "boundary owner data");
  assert.equal((await readdir(f.aliases)).length, 512);
  await f.unlocked();
});

test("512 aliases refuse a new owner before profile creation while a registered owner still reconnects", async (t) => {
  const f = await setup(t);
  const keys = await seedRegisteredProfiles(f, 512);
  const before = (await readdir(f.aliases)).sort();
  for (const host of [hostIdentity(), { kind: "local" } as const]) {
    const attempted = createProfileIdentity({ hostIdentity: host, ...paths });
    await assert.rejects(DevContainerBackend.start({ host: f.host, ...paths, hostIdentity: host, localDataBaseDir: f.home }), /Explicit profile selection or migration/u);
    assert.equal(await access(join(f.root, attempted)).then(() => true, () => false), false);
    assert.deepEqual((await readdir(f.aliases)).sort(), before);
    assert.equal(f.host.commands.some((command) => command.startsWith("devcontainer up ")), false);
    await f.unlocked();
  }
  const retained = await f.resolve({ ...ssh, username: "registered" });
  assert.equal(retained.identity, keys[0]);
  assert.equal(await readFile(join(retained.profilePath, "preserved.txt"), "utf8"), "fixture retained data");
  assert.deepEqual((await readdir(f.aliases)).sort(), before);
  await f.unlocked();
});

test("an existing 513-alias inventory refuses without changing aliases or retained profiles", async (t) => {
  const f = await setup(t);
  await seedRegisteredProfiles(f, 513, profile());
  const before = (await readdir(f.aliases)).sort();
  await assert.rejects(DevContainerBackend.start({ host: f.host, ...paths, hostIdentity: hostIdentity() }), /Explicit profile selection or migration/u);
  assert.deepEqual((await readdir(f.aliases)).sort(), before);
  assert.equal(await readFile(join(f.root, profile(), "preserved.txt"), "utf8"), "fixture retained data");
  assert.equal(f.host.commands.some((command) => command.startsWith("devcontainer up ")), false);
  await f.unlocked();
});

const retainedHash = legacy(hostIdentity());
const malformedAliases: Array<[string, Buffer]> = [
  ["65-byte terminal NUL", Buffer.concat([Buffer.from(retainedHash), Buffer.from([0])])],
  ["65-byte leading NUL", Buffer.concat([Buffer.from([0]), Buffer.from(retainedHash)])],
  ["65-byte embedded NUL", Buffer.concat([Buffer.from(retainedHash.slice(0, 32)), Buffer.from([0]), Buffer.from(retainedHash.slice(32))])],
  ["terminal CR", Buffer.from(retainedHash + "\r")],
  ["embedded newline", Buffer.from(retainedHash.slice(0, 32) + "\n" + retainedHash.slice(32))],
  ["two terminal newlines", Buffer.from(retainedHash + "\n\n")],
  ["uppercase hexadecimal", Buffer.from(retainedHash.toUpperCase())],
  ["short hash", Buffer.from(retainedHash.slice(1))],
  ["extra hexadecimal byte", Buffer.from(retainedHash + "a")],
  ["empty record", Buffer.alloc(0)],
];
for (const [name, record] of malformedAliases) test(`raw alias validation refuses ${name} before container startup`, async (t) => {
  const f = await setup(t);
  await f.seed(retainedHash);
  await mkdir(f.aliases, { recursive: true });
  const aliasPath = join(f.aliases, profile() + ".profile");
  await writeFile(aliasPath, record);
  await assert.rejects(DevContainerBackend.start({ host: f.host, ...paths, hostIdentity: hostIdentity() }), /Explicit profile selection or migration/u);
  assert.deepEqual(await readFile(aliasPath), record);
  assert.equal(await readFile(join(f.root, retainedHash, "preserved.txt"), "utf8"), "fixture retained data");
  assert.equal(await access(join(f.root, profile())).then(() => true, () => false), false);
  assert.equal(f.host.commands.some((command) => command.startsWith("devcontainer up ")), false);
  await f.unlocked();
});
for (const newline of [false, true]) test(`valid full alias record ${newline ? "with" : "without"} terminal newline reconnects`, async (t) => {
  const f = await setup(t);
  await f.seed(retainedHash);
  await mkdir(f.aliases, { recursive: true });
  await writeFile(join(f.aliases, profile() + ".profile"), retainedHash + (newline ? "\n" : ""));
  assert.equal((await f.resolve()).identity, retainedHash);
  await f.unlocked();
});

test("raw-byte validation utility failure refuses without consuming a NUL-bearing alias", async (t) => {
  const f = await setup(t);
  await f.seed(retainedHash);
  await f.alias(profile(), retainedHash);
  const tools = join(f.home, "validation-fault-tools"); await mkdir(tools);
  await writeFile(join(tools, "tr"), "#!/bin/sh\nexit 25\n");
  await chmod(join(tools, "tr"), 0o755);
  f.host.executablePath = `${tools}:${process.env.PATH}`;
  await assert.rejects(f.resolve(), /exit code 25/u);
  await f.unlocked();
  assert.equal(await readFile(join(f.aliases, profile() + ".profile"), "utf8"), retainedHash + "\n");
  assert.equal(await readFile(join(f.root, retainedHash, "preserved.txt"), "utf8"), "fixture retained data");
  f.host.executablePath = process.env.PATH;
  assert.equal((await f.resolve()).identity, retainedHash);
});

test("failed final alias rename cleans temporary state and retains legacy data for retry", async (t) => {
  const f = await setup(t); await f.seed(retainedHash);
  const tools = join(f.home, "rename-fault-tools"); await mkdir(tools);
  await writeFile(join(tools, "mv"), "#!/bin/sh\nexit 24\n");
  await chmod(join(tools, "mv"), 0o755);
  f.host.executablePath = `${tools}:${process.env.PATH}`;
  await assert.rejects(f.resolve(), /exit code 24/u);
  await f.unlocked();
  assert.deepEqual(await readdir(f.aliases), []);
  assert.equal(await readFile(join(f.root, retainedHash, "preserved.txt"), "utf8"), "fixture retained data");
  f.host.executablePath = process.env.PATH;
  assert.equal((await f.resolve()).identity, retainedHash);
});
