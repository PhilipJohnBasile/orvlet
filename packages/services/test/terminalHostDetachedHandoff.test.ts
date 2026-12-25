// Run with: pnpm exec tsx --test packages/services/test/terminalHostDetachedHandoff.test.ts
// Covers the real PTY process that owns a task handoff after its Local Host disconnects.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import type { IServiceAccessor } from "@orvlet/services";
import {
  probeTerminalHost as probeTerminalHostImpl,
  type TerminalHostClient,
  type TerminalHostLauncher,
} from "../src/terminal/terminalHost/terminalHostClient.js";
import {
  TERMINAL_HOST_PROTOCOL_VERSION,
  parseTerminalHostRequest,
  terminalHostPaths,
} from "../src/terminal/terminalHost/terminalHostProtocol.js";
import { createTerminalService as createTerminalServiceImpl } from "../src/terminal/terminalService.js";
import type { ISettingService } from "../src/setting/setting.js";
import {
  createTerminalHandoffService,
  type TerminalHandoffPorts,
} from "../src/terminalHandoff/terminalHandoffService.js";
import {
  appendRestoredTerminalSessions,
  createWorkspaceTerminalState,
} from "../../ui/src/terminal/terminalPanelState.js";

const SCRATCH_PARENT =
  process.env.ORVLET_TEST_SHORT_TMP ?? `/private/tmp/orvlet-test-${process.getuid?.() ?? 0}`;
const HOST_TMPDIR = join(SCRATCH_PARENT, "host-tmp");
const MAIN = fileURLToPath(
  new URL("../src/terminal/terminalHost/terminalHostMain.ts", import.meta.url),
);
const LAUNCHER: TerminalHostLauncher = {
  command: process.execPath,
  args: ["--import", import.meta.resolve("tsx"), MAIN, "--orvlet-terminal-host"],
  // Only tests run the host through tsx; a private TMPDIR keeps its loader cache small and unshared
  // so a cold host start stays within the client's start budget under parallel gate load.
  env: { TMPDIR: HOST_TMPDIR },
};
const folders: string[] = [];
const hostPids = new Set<number>();
// Registered so `after` releases them even when a test failed halfway; an undisposed service, an
// open client socket or a listening fake host would keep the test worker from ever exiting.
const clients = new Set<TerminalHostClient>();
const services = new Set<ReturnType<typeof createTerminalServiceImpl>>();
const servers = new Set<Server>();

async function probeTerminalHost(dir: string): Promise<TerminalHostClient | null> {
  const client = await probeTerminalHostImpl(dir);
  if (client) clients.add(client);
  return client;
}

function createTerminalService(
  dependencies: Parameters<typeof createTerminalServiceImpl>[0],
): ReturnType<typeof createTerminalServiceImpl> {
  const service = createTerminalServiceImpl(dependencies);
  services.add(service);
  return service;
}

function createServer(listener: (socket: Socket) => void): Server {
  const server = createNetServer(listener);
  servers.add(server);
  server.once("close", () => servers.delete(server));
  return server;
}

function descendantsOf(pid: number): number[] {
  const out = execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  const childrenByParent = new Map<number, number[]>();
  for (const line of out.split("\n")) {
    const [a, b] = line.trim().split(/\s+/).map(Number);
    if (!a || b === undefined) continue;
    childrenByParent.set(b, [...(childrenByParent.get(b) ?? []), a]);
  }
  const result: number[] = [];
  const stack = [...(childrenByParent.get(pid) ?? [])];
  while (stack.length) {
    const next = stack.pop()!;
    result.push(next);
    stack.push(...(childrenByParent.get(next) ?? []));
  }
  return result;
}

const request = (overrides: Record<string, unknown> = {}) => ({
  t: "createHandoff",
  rid: 1,
  workspaceKey: "/work/project",
  cwd: "/work/project",
  cols: 80,
  rows: 24,
  shell: "/Applications/Orvlet.app/Contents/MacOS/Orvlet",
  args: ["--resume", "task-1"],
  env: { TERM: "xterm-256color", ORVLET_SESSION_HANDOFF_TOKEN: "lease-token-is-process-env-only" },
  handoff: { taskId: "task-1", handoffId: "handoff-1" },
  ...overrides,
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function scratchDir(): Promise<string> {
  await mkdir(HOST_TMPDIR, { recursive: true });
  const dir = await mkdtemp(join(SCRATCH_PARENT, "w7th-"));
  folders.push(dir);
  await chmod(dir, 0o700);
  return dir;
}

after(async () => {
  // Release everything the tests created, including what a failed assertion left behind, then end
  // any test-spawned descendant of this worker still alive (hosts, their PTYs, local fallbacks).
  for (const service of services) {
    try {
      service.disposeAll();
    } catch {
      // Already disposed.
    }
  }
  for (const client of clients) {
    try {
      client.close();
    } catch {
      // Already closed.
    }
  }
  for (const server of servers) {
    server.closeAllConnections?.();
    server.close();
  }
  const leftovers = new Set<number>(hostPids);
  for (const descendant of descendantsOf(process.pid)) leftovers.add(descendant);
  for (const dir of folders) {
    const pid = Number((await readFile(terminalHostPaths(dir).pid, "utf8").catch(() => "")).trim());
    // Only a pid proven to descend from this worker is ever taken from a file.
    if (Number.isInteger(pid) && pid > 1 && leftovers.has(pid)) {
      for (const descendant of descendantsOf(pid)) leftovers.add(descendant);
    }
  }
  for (const pid of leftovers) {
    if (pid !== process.pid && alive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  for (const dir of folders) await rm(dir, { recursive: true, force: true });
});

test("validates bounded command arguments and non-secret handoff identity", () => {
  assert.deepEqual(parseTerminalHostRequest(request()), {
    t: "createHandoff",
    rid: 1,
    workspaceKey: "/work/project",
    cwd: "/work/project",
    cols: 80,
    rows: 24,
    shell: "/Applications/Orvlet.app/Contents/MacOS/Orvlet",
    args: ["--resume", "task-1"],
    env: {
      TERM: "xterm-256color",
      ORVLET_SESSION_HANDOFF_TOKEN: "lease-token-is-process-env-only",
    },
    handoff: { taskId: "task-1", handoffId: "handoff-1" },
  });
  assert.equal(
    parseTerminalHostRequest(
      request({ handoff: { taskId: "../outside", handoffId: "handoff-1" } }),
    ),
    null,
  );
  assert.equal(
    parseTerminalHostRequest(request({ handoff: { taskId: "task-1", handoffId: "" } })),
    null,
  );
  assert.equal(
    parseTerminalHostRequest(
      request({ args: Array.from({ length: 33 }, (_, index) => `arg-${index}`) }),
    ),
    null,
  );
  assert.equal(parseTerminalHostRequest(request({ args: ["--resume", "other-task"] })), null);
  assert.equal(parseTerminalHostRequest(request({ args: ["--resume", "task-1\0bad"] })), null);
});

test("the Local Host handoff launch carries its task and handoff identifiers", async () => {
  const ports: TerminalHandoffPorts = {
    grant: async () => ({ token: "t".repeat(43) }),
    release: async () => ({ status: "released" }),
    resolveProgram: (_target, taskId) => ({
      file: "/app/orvlet",
      args: ["--resume", taskId],
      env: {},
    }),
    baseEnv: () => ({ PATH: "/usr/bin" }),
    stopTerminal: async () => undefined,
    createId: () => "handoff-1",
  };
  const service = createTerminalHandoffService(ports);
  const entry = await service.begin({ workspacePath: "/work/project", taskId: "task-1" });
  const launch = service.takeLaunch(entry.handoffId);

  assert.ok(launch);
  assert.deepEqual(launch.persistentHandoff, { taskId: "task-1", handoffId: "handoff-1" });
  launch.onExit(0);
  await new Promise((resolve) => setImmediate(resolve));
  service.disposeAll();
});

test("detects a compatible older host that lacks the handoff capability", async () => {
  const dir = await scratchDir();
  const paths = terminalHostPaths(dir);
  const token = "old-host-token";
  await writeFile(paths.token, token, { mode: 0o600 });
  const oldHost = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.once("data", (chunk: string) => {
      const hello = JSON.parse(chunk.trim()) as { t?: string; token?: string };
      if (hello.t !== "hello" || hello.token !== token) {
        socket.destroy();
        return;
      }
      socket.write(
        `${JSON.stringify({ t: "ready", pid: process.pid, maxSessions: 16, v: TERMINAL_HOST_PROTOCOL_VERSION })}\n`,
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    oldHost.once("error", reject);
    oldHost.listen(paths.socket, resolve);
  });
  await chmod(paths.socket, 0o600);

  const client = await probeTerminalHost(dir);
  assert.ok(client);
  assert.equal(client.supportsDetachedHandoffCreate, false);
  client.close();
  await new Promise<void>((resolve) => oldHost.close(() => resolve()));
});

test("keeps and reattaches the same real TUI PTY after the Local Host disconnects", async () => {
  const dir = await scratchDir();
  const tuiFixture = join(dir, "orvlet-tui-fixture");
  const pidFile = join(dir, "tui.pid");
  await writeFile(
    tuiFixture,
    '#!/bin/sh\n[ "$1" = "--resume" ] && [ "$2" = "task-1" ] || exit 9\necho $$ > "$ORVLET_TEST_PID_FILE"\nsleep 0.25\nprintf "\\033[31mAPI_KEY=sk_live_test_secret\\033[0m\\r\\nready\\r\\n"\nexec sleep 60\n',
  );
  await chmod(tuiFixture, 0o700);
  const settingService = {
    get: async () => ({
      terminalKeepRunningAfterQuit: true,
      terminalShellIntegration: false,
      terminalInheritSystemProfile: false,
    }),
  } as unknown as ISettingService;
  let startedTerminalId: string | undefined;
  const terminalService = createTerminalService({
    settingService,
    persistentHost: { dir, launcher: LAUNCHER, limits: { emptyExitMs: 60_000 } },
    takeHandoffLaunch: () => ({
      file: tuiFixture,
      args: ["--resume", "task-1"],
      cwd: "/tmp",
      env: {
        PATH: "/usr/bin:/bin",
        HOME: dir,
        TERM: "xterm-256color",
        ORVLET_TEST_PID_FILE: pidFile,
        ORVLET_SESSION_HANDOFF_TOKEN: "lease-token-is-process-env-only",
      },
      label: "Orvlet",
      persistentHandoff: { taskId: "task-1", handoffId: "handoff-1" },
      onStarted(terminalId) {
        startedTerminalId = terminalId;
      },
      onExit() {},
    }),
  });

  await terminalService.create({
    cols: 80,
    rows: 24,
    cwd: "/tmp",
    workspaceKey: "/work/project",
    handoffId: "handoff-1",
  });
  assert.equal(startedTerminalId, "0", "the Local Host registered the TUI terminal");
  const hostProbe = await probeTerminalHost(dir);
  assert.ok(hostProbe);
  hostPids.add(hostProbe.hostPid);
  hostProbe.close();

  let tuiPid = 0;
  await waitFor(async () => {
    try {
      tuiPid = Number((await readFile(pidFile, "utf8")).trim());
      return Number.isInteger(tuiPid) && alive(tuiPid);
    } catch {
      return false;
    }
  }, "handoff TUI start");
  let outputSnapshot: ReturnType<typeof terminalService.snapshotWorkspaceTerminalOutput> = null;
  await waitFor(() => {
    outputSnapshot = terminalService.snapshotWorkspaceTerminalOutput({
      workspaceKey: "/work/project",
    });
    return Boolean(outputSnapshot?.terminals[0]?.outputTail.includes("ready"));
  }, "the TUI output to reach the Host ring");
  assert.doesNotMatch(outputSnapshot!.terminals[0]!.outputTail, /sk_live_test_secret/u);
  assert.equal(
    terminalService.snapshotWorkspaceTerminalOutput({ workspaceKey: "remote:/work/project" }),
    null,
    "a matching filesystem path does not select another workspace identity",
  );
  terminalService.disposeAll();

  const reattachedClient = await probeTerminalHost(dir);
  assert.ok(reattachedClient);
  assert.equal(reattachedClient.supportsDetachedHandoffCreate, true);
  await waitFor(
    async () => !(await reattachedClient.list()).some((session) => session.attached),
    "PTY detach",
  );
  const sessions = await reattachedClient.list();
  assert.deepEqual(
    sessions.map((session) => ({
      id: session.id,
      attached: session.attached,
      handoff: session.handoff,
    })),
    [
      {
        id: sessions[0]!.id,
        attached: false,
        handoff: { taskId: "task-1", handoffId: "handoff-1" },
      },
    ],
  );
  assert.equal(
    JSON.stringify(sessions).includes("lease-token"),
    false,
    "the token is absent from host metadata",
  );

  const reopenedService = createTerminalService({
    settingService,
    persistentHost: { dir, launcher: LAUNCHER, limits: { emptyExitMs: 60_000 } },
  });
  const background = await reopenedService.listBackgroundTerminals({
    workspaceKey: "/work/project",
  });
  assert.deepEqual(
    background,
    { unattached: 0 },
    "the task TUI is not counted as an ordinary background terminal",
  );
  const uiServices = {} as IServiceAccessor;
  const initialPanel = createWorkspaceTerminalState({
    workspaceKey: "/work/project",
    services: uiServices,
  });
  const panelAfterBackgroundCount = appendRestoredTerminalSessions(
    {
      sessions: { [initialPanel.session.id]: initialPanel.session },
      workspaces: { ["/work/project"]: initialPanel.workspace },
    },
    {
      workspaceKey: "/work/project",
      services: uiServices,
      count: background.unattached,
    },
  );
  assert.equal(
    panelAfterBackgroundCount.workspaces["/work/project"]!.sessionIds.length,
    1,
    "reopening does not add a generic terminal tab for the detached handoff",
  );

  const ordinaryReattachTab = await reopenedService.create({
    cols: 80,
    rows: 24,
    cwd: "/work/project",
    workspaceKey: "/work/project",
    reattach: true,
  });
  assert.equal(ordinaryReattachTab.restored, undefined);
  const sessionsAfterOrdinaryTab = await reattachedClient.list();
  const handoffSession = sessionsAfterOrdinaryTab.find((session) => session.handoff);
  assert.ok(handoffSession);
  assert.equal(handoffSession.attached, false, "ordinary reattach leaves the handoff PTY alone");
  const ordinarySession = sessionsAfterOrdinaryTab.find(
    (session) => !session.handoff && session.attached,
  );
  assert.ok(ordinarySession);
  assert.equal(
    sessionsAfterOrdinaryTab.filter((session) => !session.handoff && session.attached).length,
    1,
    "the generic tab starts its own shell instead of claiming the handoff TUI",
  );
  reopenedService.disposeAll();
  await waitFor(
    async () =>
      (await reattachedClient.list()).some(
        (session) => session.id === ordinarySession.id && !session.attached,
      ),
    "the ordinary tab shell detach",
  );
  await reattachedClient.kill(ordinarySession.id);

  const attached = await reattachedClient.attach(sessions[0]!.id);
  assert.equal(attached.exited, null);
  assert.ok(alive(tuiPid), "reattachment refers to the same live TUI process");

  await reattachedClient.kill(sessions[0]!.id);
  await waitFor(() => !alive(tuiPid), "handoff TUI shutdown");
  await reattachedClient.killAll();
  await waitFor(() => !alive(reattachedClient.hostPid), "terminal host shutdown");
});
