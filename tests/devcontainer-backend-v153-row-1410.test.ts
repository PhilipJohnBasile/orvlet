import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { quotePosixShellArg } from "../packages/server/src/remote/posixShell.ts";
import { devContainerCliCompatibilityProblem } from "../packages/server/src/remote/devcontainer-cli.ts";
import type {
  IRemoteBackend,
  RemoteEnvironment,
  RemoteUploadOptions,
  StdioStream,
} from "../packages/server/src/remote/backend.ts";
import { createCloseEventController } from "../packages/server/src/remote/closeEvent.ts";
import {
  buildDevContainerExecCommand,
  buildDevContainerUpCommand,
  DevContainerBackend,
  resolveDevContainerConfig,
} from "../packages/server/src/remote/devcontainer-backend.ts";

const WORKSPACE = "/workspace/a project";
const CONFIG = `${WORKSPACE}/.devcontainer/devcontainer.json`;
const UP_SUCCESS = JSON.stringify({
  outcome: "success",
  containerId: "container-1410",
  remoteUser: "vscode",
  remoteWorkspaceFolder: "/workspaces/project",
});

class FakeHostBackend implements IRemoteBackend {
  readonly commands: string[] = [];
  readonly files = new Set([CONFIG]);
  readonly uploadedFiles = new Map<string, Buffer>();
  upOutput = UP_SUCCESS;
  upExitCode = 0;
  cliAvailable = true;
  versionOutput = "cli=0.89.0\ndocker=29.5.2\n";
  holdUp = false;
  holdProfileResolution = false;
  disposed = false;
  directUploadCount = 0;

  async detect(): Promise<RemoteEnvironment> {
    throw new Error("The Dev Container backend must detect inside the container");
  }

  async upload(
    _localPath: string,
    _remotePath: string,
    _options?: RemoteUploadOptions,
  ): Promise<void> {
    this.directUploadCount += 1;
  }

  async exists(remotePath: string): Promise<boolean> {
    return this.files.has(remotePath);
  }

  async readFile(): Promise<string> {
    throw new Error("The Dev Container backend must read inside the container");
  }

  async exec(command: string): Promise<StdioStream> {
    this.commands.push(command);
    if (command.includes('aliases="$base/.profile-aliases"')) {
      if (this.holdProfileResolution) {
        return {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          onClose: createCloseEventController().event,
        };
      }
      const identity = command.match(/canonical='([0-9a-f]{64})'/u)?.[1];
      assert.ok(identity, "profile resolution request contains a canonical identity");
      return this.completedStream(`OK\n${identity}\n/home/test/.orvlet/devcontainers/${identity}`, 0);
    }
    if (command === "command -v devcontainer >/dev/null 2>&1" && !this.cliAvailable) {
      return this.completedStream("", 127, "private CLI diagnostics");
    }
    if (command.startsWith("printf 'cli=%s")) {
      return this.completedStream(this.versionOutput, 0);
    }
    if (command.startsWith("devcontainer up ")) {
      if (this.holdUp) {
        return {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          onClose: createCloseEventController().event,
        };
      }
      return this.completedStream(this.upOutput, this.upExitCode, "project lifecycle output");
    }
    if (command.includes('profile="$HOME/.orvlet/devcontainers/')) {
      const identity = command.match(
        /profile="\$HOME\/\.orvlet\/devcontainers\/([0-9a-f]+)"/u,
      )?.[1];
      return this.completedStream(`/home/test/.orvlet/devcontainers/${identity ?? "unknown"}`, 0);
    }
    if (command.includes("uname -s; uname -m")) {
      return this.completedStream("Linux\nx86_64\n", 0);
    }
    if (command.includes("test -f")) {
      return this.completedStream("OK", 0);
    }
    if (command.includes("cat >")) {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const closeEvent = createCloseEventController();
      const chunks: Buffer[] = [];
      stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
      stdin.once("finish", () => {
        const destination = command.match(/cat > '([^']+)'/u)?.[1] ?? "unknown";
        this.uploadedFiles.set(destination, Buffer.concat(chunks));
        stdout.end();
        stderr.end();
        closeEvent.fire(0);
      });
      return { stdin, stdout, stderr, onClose: closeEvent.event };
    }
    if (command.includes("cat")) {
      return this.completedStream("container-file", 0);
    }
    return this.completedStream("", 0);
  }

  dispose(): void {
    this.disposed = true;
  }

  private completedStream(output: string, exitCode: number, stderrOutput = ""): StdioStream {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const closeEvent = createCloseEventController();
    setTimeout(() => {
      stdout.end(output);
      stderr.end(stderrOutput);
      closeEvent.fire(exitCode);
    }, 0);
    return { stdin, stdout, stderr, onClose: closeEvent.event };
  }
}

async function makeBackend(
  host: FakeHostBackend,
  localDataBaseDir: string,
  workspaceFolder = WORKSPACE,
  hostIdentity: { kind: "local" | "ssh"; sshTarget?: { host: string; username: string } } = {
    kind: "local",
  },
  signal?: AbortSignal,
): Promise<DevContainerBackend> {
  return DevContainerBackend.start({
    host,
    workspaceFolder,
    localDataBaseDir,
    hostIdentity,
    signal,
  });
}

test("Dev Container config detection prefers the standard nested config and supports the root fallback", async () => {
  const host = new FakeHostBackend();
  assert.deepEqual(await resolveDevContainerConfig(host, WORKSPACE), {
    workspaceFolder: WORKSPACE,
    configPath: CONFIG,
  });

  host.files.delete(CONFIG);
  host.files.add(`${WORKSPACE}/.devcontainer.json`);
  assert.deepEqual(await resolveDevContainerConfig(host, WORKSPACE), {
    workspaceFolder: WORKSPACE,
    configPath: `${WORKSPACE}/.devcontainer.json`,
  });

  await assert.rejects(resolveDevContainerConfig(host, "relative/project"), /absolute path/u);
  host.files.clear();
  await assert.rejects(
    resolveDevContainerConfig(host, WORKSPACE),
    /No Dev Container configuration/u,
  );
});

test("CLI command builders quote host paths and execute the remote command inside the container", () => {
  const up = buildDevContainerUpCommand({
    workspaceFolder: "/Users/test/a project's repo",
    configPath: "/Users/test/a project's repo/.devcontainer/devcontainer.json",
    profilePath: "/Users/test/.orvlet/devcontainers/abc123",
    profileIdentity: "abc123",
  });
  assert.ok(
    up.includes(`--workspace-folder ${quotePosixShellArg("/Users/test/a project's repo")}`),
  );
  assert.match(
    up,
    /--mount 'type=bind,source=\/Users\/test\/\.orvlet\/devcontainers\/abc123,target=\/orvlet-profile'/u,
  );
  // The official CLI has no --output-format flag on `up` (its result JSON is the last stdout
  // line); passing one makes every real start exit 1 (found by tests/devcontainer-real-row1410).
  assert.equal(up.includes("--output-format"), false);
  assert.match(up, /--log-format json/u);

  const inside = buildDevContainerExecCommand({
    workspaceFolder: "/host/project",
    configPath: "/host/project/.devcontainer/devcontainer.json",
    profileIdentity: "abc123",
    command: "printf '%s\\n' 'command with spaces'",
  });
  assert.match(inside, /'devcontainer' 'exec'/u);
  // `up` labels the container only with the profile id label, so exec must look it up by it.
  assert.match(inside, /'--id-label' 'orvlet.devcontainer-profile=abc123'/u);
  assert.match(inside, /'ORVLET_DATA_BASE_DIR=\/orvlet-profile'/u);
  assert.match(inside, /'ORVLET_DESKTOP_HOME_DIR=\/orvlet-profile'/u);
  assert.match(inside, /'printf/u);
  assert.throws(
    () =>
      buildDevContainerUpCommand({
        workspaceFolder: WORKSPACE,
        configPath: CONFIG,
        profilePath: "/path/with,comma",
        profileIdentity: "key",
      }),
    /comma/u,
  );
});

test("startup validates the official CLI result, runs detection and uploads through container exec", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-devcontainer-row-1410-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const host = new FakeHostBackend();
  const backend = await makeBackend(host, directory);
  assert.equal(backend.workspaceFolder, "/workspaces/project");
  assert.equal(backend.containerId, "container-1410");
  assert.equal((await backend.detect()).platform, "linux");
  assert.equal((await backend.detect()).arch, "x64");

  const uploadFile = join(directory, "server.js");
  await writeFile(uploadFile, "server bundle");
  await backend.upload(uploadFile, "~/.orvlet/server/server.js");
  assert.equal(host.directUploadCount, 0);
  assert.equal(
    [...host.uploadedFiles.values()][0]?.toString("utf8"),
    "server bundle",
    "asset bytes are sent through the devcontainer exec stdin channel",
  );
  assert.ok(host.commands.some((command) => command.startsWith("devcontainer up ")));
  assert.ok(host.commands.some((command) => command.includes("uname -s; uname -m")));
  assert.ok(
    host.commands.some((command) => command.includes("ORVLET_DATA_BASE_DIR=/orvlet-profile")),
  );

  const commandStream = await backend.exec("echo inside");
  assert.ok(commandStream);
  await backend.disposeAndWait();
  assert.equal(host.disposed, true);
});

test("Dev Container profiles separate execution hosts and workspace folders", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-devcontainer-profile-row-1410-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const local = await makeBackend(new FakeHostBackend(), directory);
  const ssh = await makeBackend(new FakeHostBackend(), directory, WORKSPACE, {
    kind: "ssh",
    sshTarget: { host: "build.example", username: "dev" },
  });
  const otherHost = new FakeHostBackend();
  otherHost.files.add("/workspace/other/.devcontainer/devcontainer.json");
  const otherWorkspace = await makeBackend(otherHost, directory, "/workspace/other");
  assert.notEqual(local.profileKey, ssh.profileKey);
  assert.notEqual(local.profileKey, otherWorkspace.profileKey);
  assert.ok(local.profileKey.length > 30);
  assert.ok(ssh.profileKey.length > 30);
});

test("missing CLI and invalid startup output fail closed without leaking CLI diagnostics", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-devcontainer-fail-row-1410-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const missingConfig = new FakeHostBackend();
  missingConfig.files.clear();
  await assert.rejects(makeBackend(missingConfig, directory), /No Dev Container configuration/u);
  assert.equal(missingConfig.disposed, true);

  const missingCli = new FakeHostBackend();
  missingCli.cliAvailable = false;
  await assert.rejects(
    makeBackend(missingCli, directory),
    /official Dev Container CLI is unavailable/u,
  );
  assert.equal(missingCli.disposed, true);
  assert.equal(
    missingCli.commands.some((command) => command.startsWith("devcontainer up ")),
    false,
  );

  const badResult = new FakeHostBackend();
  badResult.upOutput = JSON.stringify({
    outcome: "error",
    containerId: "container-1410",
    remoteWorkspaceFolder: "/workspaces/project",
  });
  await assert.rejects(makeBackend(badResult, directory), /invalid startup result/u);
  assert.equal(badResult.disposed, true);

  const failedUp = new FakeHostBackend();
  failedUp.upExitCode = 23;
  await assert.rejects(makeBackend(failedUp, directory), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /exit code 23/u);
    assert.equal(error.message.includes("project lifecycle output"), false);
    return true;
  });
});

test("an old CLI on Docker 29 is refused before up instead of hanging", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-devcontainer-version-row-1410-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const old = new FakeHostBackend();
  old.versionOutput = "cli=0.72.0\ndocker=29.5.2\n";
  await assert.rejects(makeBackend(old, directory), /0\.72\.0.*Docker 29\.5\.2.*0\.80\.2 or later/u);
  assert.equal(old.disposed, true);
  assert.equal(old.commands.some((command) => command.startsWith("devcontainer up ")), false);

  assert.equal(devContainerCliCompatibilityProblem("cli=0.72.0\ndocker=28.4.0\n"), undefined);
  assert.equal(devContainerCliCompatibilityProblem("cli=0.80.2\ndocker=29.0.0\n"), undefined);
  assert.equal(devContainerCliCompatibilityProblem("cli=1.0.0\ndocker=30.1.0\n"), undefined);
  assert.equal(devContainerCliCompatibilityProblem("cli=\ndocker=29.5.2\n"), undefined);
  assert.equal(devContainerCliCompatibilityProblem("cli=0.72.0\ndocker=\n"), undefined);
  assert.match(devContainerCliCompatibilityProblem("cli=0.80.1\ndocker=29.0.0\n") ?? "", /0\.80\.1/u);
});

test("canceling while devcontainer up is running disposes the selected host", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-devcontainer-cancel-row-1410-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const host = new FakeHostBackend();
  host.holdUp = true;
  const controller = new AbortController();
  const startPromise = makeBackend(
    host,
    directory,
    WORKSPACE,
    { kind: "local" },
    controller.signal,
  );

  while (!host.commands.some((command) => command.startsWith("devcontainer up "))) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  controller.abort();
  await assert.rejects(startPromise, { name: "AbortError" });
  assert.equal(host.disposed, true);
});


test("canceling during profile resolution disposes the host without starting or falling back", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-devcontainer-profile-cancel-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const host = new FakeHostBackend();
  host.holdProfileResolution = true;
  const controller = new AbortController();
  const start = makeBackend(host, directory, WORKSPACE, { kind: "local" }, controller.signal);
  while (!host.commands.some((command) => command.includes('aliases="$base/.profile-aliases"'))) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  controller.abort();
  await assert.rejects(start, (error: unknown) => error instanceof Error && error.name === "AbortError");
  assert.equal(host.disposed, true);
  assert.equal(host.commands.some((command) => command.startsWith("devcontainer up ")), false);
  assert.equal(host.commands.some((command) => command.includes("ORVLET_DATA_BASE_DIR=/orvlet-profile")), false);
});

for (const lateOutcome of ["success", "error"] as const) {
  test(`canceling pending config discovery rejects before its late ${lateOutcome}`, { timeout: 2000 }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "orvlet-devcontainer-config-cancel-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    let entered = false;
    let complete!: (value: boolean) => void;
    let fail!: (error: Error) => void;
    const pending = new Promise<boolean>((resolve, reject) => { complete = resolve; fail = reject; });
    class PendingConfigHost extends FakeHostBackend {
      override exists(): Promise<boolean> { entered = true; return pending; }
    }
    const host = new PendingConfigHost();
    const controller = new AbortController();
    const start = makeBackend(host, directory, WORKSPACE, { kind: "local" }, controller.signal);
    while (!entered) await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await assert.rejects(start, { name: "AbortError" });
    assert.equal(host.disposed, true);
    assert.deepEqual(host.commands, []);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    if (lateOutcome === "success") complete(true);
    else fail(new Error("late host failure"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(host.commands, []);
  });
}

test("canceling the running CLI prerequisite disposes the host before profile setup", { timeout: 2000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-devcontainer-cli-cancel-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const closeEvent = createCloseEventController();
  class PendingCliHost extends FakeHostBackend {
    override async exec(command: string): Promise<StdioStream> {
      if (command === "command -v devcontainer >/dev/null 2>&1") {
        this.commands.push(command);
        return { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), onClose: closeEvent.event };
      }
      return super.exec(command);
    }
  }
  const host = new PendingCliHost();
  const controller = new AbortController();
  const start = makeBackend(host, directory, WORKSPACE, { kind: "local" }, controller.signal);
  while (!host.commands.length) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(start, { name: "AbortError" });
  assert.equal(host.disposed, true);
  closeEvent.fire(0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(host.commands, ["command -v devcontainer >/dev/null 2>&1"]);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("canceling before the CLI exec stream arrives rejects and ignores its late result", { timeout: 2000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-devcontainer-exec-cancel-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let complete!: (stream: StdioStream) => void;
  const pending = new Promise<StdioStream>((resolve) => { complete = resolve; });
  class PendingExecHost extends FakeHostBackend {
    override exec(command: string): Promise<StdioStream> { this.commands.push(command); return pending; }
  }
  const host = new PendingExecHost();
  const controller = new AbortController();
  const start = makeBackend(host, directory, WORKSPACE, { kind: "local" }, controller.signal);
  while (!host.commands.length) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(start, { name: "AbortError" });
  assert.equal(host.disposed, true);
  complete({ stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), onClose: createCloseEventController().event });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(host.commands, ["command -v devcontainer >/dev/null 2>&1"]);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("config discovery removes prerequisite abort listeners on success and failure", async () => {
  const host = new FakeHostBackend();
  const controller = new AbortController();
  await resolveDevContainerConfig(host, WORKSPACE, { signal: controller.signal });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  host.files.clear();
  await assert.rejects(resolveDevContainerConfig(host, WORKSPACE, { signal: controller.signal }), /No Dev Container configuration/u);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  controller.abort();
  await assert.rejects(resolveDevContainerConfig(host, WORKSPACE, { signal: controller.signal }), { name: "AbortError" });
});

test("an exec upload reads the CLI's output so a chatty host cannot stall it (specs/ssh-remote-workspaces.md, Connection loss)", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-devcontainer-row-1410-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // Like a transport with flow control: the "remote" writes its diagnostics first and reads stdin
  // only after the client has taken them, so unread output blocks the upload.
  class ChattyUploadHost extends FakeHostBackend {
    override async exec(command: string): Promise<StdioStream> {
      if (!command.includes("cat >")) return super.exec(command);
      this.commands.push(command);
      const stdin = new PassThrough();
      const stdout = new PassThrough({ highWaterMark: 1024 });
      const stderr = new PassThrough({ highWaterMark: 1024 });
      const closeEvent = createCloseEventController();
      void (async () => {
        for (const channel of [stdout, stderr]) {
          while (channel.write(Buffer.alloc(1024, 120))) {
            // Fill until the reader must take data.
          }
          await new Promise((resolve) => channel.once("drain", resolve));
        }
        const chunks: Buffer[] = [];
        stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
        stdin.once("end", () => {
          this.uploadedFiles.set("chatty", Buffer.concat(chunks));
          stdout.end();
          stderr.end();
          closeEvent.fire(0);
        });
      })();
      return { stdin, stdout, stderr, onClose: closeEvent.event };
    }
  }
  const host = new ChattyUploadHost();
  const backend = await makeBackend(host, directory);
  const uploadFile = join(directory, "node");
  await writeFile(uploadFile, Buffer.alloc(256 * 1024, 3));
  let stall: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    backend.upload(uploadFile, "~/.orvlet/server/node").then(() => "uploaded"),
    new Promise((resolve) => (stall = setTimeout(() => resolve("stalled"), 5_000))),
  ]);
  clearTimeout(stall);
  assert.equal(outcome, "uploaded");
  assert.equal(host.uploadedFiles.get("chatty")?.length, 256 * 1024);
  await backend.disposeAndWait();
});
