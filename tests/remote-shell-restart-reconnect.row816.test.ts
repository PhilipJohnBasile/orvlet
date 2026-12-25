// Ledger row 816: SSH and container shells reconnect after an app restart to their exact remote
// workspace identity (specs/ssh-remote-workspaces.md, "Restart and reconnect").
//
// Each "app run" is one desktop window, composed in one Node process from production code:
// - the renderer: the real `useRemoteWorkspaceHistory` hook rendered in a DOM
//   (packages/ui/test/remoteWorkspaceWindowHarness.row816.tsx). Reconnect is the sidebar's
//   `onReconnectRemoteWorkspace(key)` (SSH host groups, Dev Container confirmation, host-key prompt,
//   waitForRemoteWorkspaceSessionReady); opening is the connection dialog's `onConnect` then
//   `onSelectProject`. Restore, persistence and the tab store are the production ones.
// - the preload bridge (packages/desktop/src/preload/index.ts) as plain calls with structured-clone
//   payloads into Main's real remote IPC handlers (`registerRemoteIpcHandlers`: payload validation,
//   connect, bind, dispose, Forget stored key). Only Electron itself is replaced (`ipcMain` records
//   the handlers).
// - the window Local Host's connection registry (createWindowRemoteConnectionRegistry) with
//   createRemoteBackend + connectRemote: detect, deploy from the local release, start the remote
//   server, handshake.
// Main's remote session manager (desktopRemoteSessions.ts), its message transport to the Host
// process and the renderer's MessagePort registration are replaced by direct calls; a real app run
// covers them. "Quit" unmounts the renderer and disposes the registry; "restart" starts a new run
// from the settings JSON the previous run wrote.
//
// SSH (opt-in; /usr/sbin/sshd and the local remote asset release; nothing touches ~/.ssh or ~/.orvlet):
//   ORVLET_TEST_SSHD=1 pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/remote-shell-restart-reconnect.row816.test.ts
// Docker (opt-in; a running Docker daemon and a Linux image already on this machine; --pull=never,
// --network=none, the containers are removed afterwards):
//   ORVLET_TEST_DOCKER=1 ORVLET_TEST_DOCKER_IMAGE=<local image> pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/remote-shell-restart-reconnect.row816.test.ts
// Docker CLI stand-in (opt-in; no Docker needed): the production Docker backend talks to a `docker`
// script whose "containers" are folders on this Mac. It exercises the Docker connection, deploy,
// remote server, PTY and reconnect path, NOT container isolation:
//   ORVLET_TEST_DOCKER_SHIM=1 pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/remote-shell-restart-reconnect.row816.test.ts
// ORVLET_TEST_REMOTE_RELEASE_VERSION=<version> uses an existing release under
// packages/desktop/remote-assets/releases when the current release identity is not built.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { AppSettings, RemoteTarget } from "../packages/shared/src/index.ts";
import type { RemoteWorkspacePlatform } from "../packages/ui/test/remoteWorkspaceWindowHarness.row816.tsx";
import type { IServiceAccessor } from "../packages/services/src/index.ts";
import { startTestSshd, sshdAvailable, withoutSshAgent } from "./support/unprivilegedSshd.ts";

// Main's remote IPC module runs for real; Electron is replaced by a stand-in whose ipcMain records
// the handlers, so the renderer's bridge can invoke them with the window's sender.
type MainHandler = (event: unknown, payload?: unknown) => unknown;
const mainHandlers = new Map<string, MainHandler>();
(globalThis as Record<string, unknown>).__orvletRow816MainHandlers = mainHandlers;
const ELECTRON_STAND_IN = `
const handlers = globalThis.__orvletRow816MainHandlers;
export const ipcMain = { handle(channel, handler) { handlers.set(channel, handler); }, on() {}, removeHandler() {} };
export const app = { on() {}, getPath: () => "/nonexistent", getAppPath: () => "/nonexistent", isPackaged: false };
export const BrowserWindow = {
  fromWebContents: (webContents) => ({ webContents, isDestroyed: () => false }),
  getAllWindows: () => [],
};
export const shell = { openExternal: async () => undefined, openPath: async () => "" };
export class Notification { static isSupported() { return false; } }
export const dialog = {};
export const systemPreferences = {};
export class MessageChannelMain {}
export default { ipcMain, app, BrowserWindow, shell, Notification, dialog, systemPreferences, MessageChannelMain };
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") return { url: "row816-stand-in:electron", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "row816-stand-in:electron")
      return { format: "module", source: ELECTRON_STAND_IN, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const REPO_ROOT = resolve(import.meta.dirname, "..");
const RELEASE_VERSION =
  process.env.ORVLET_TEST_REMOTE_RELEASE_VERSION?.trim() ||
  ((await import("../scripts/release-version.mjs")).resolveReleaseIdentity(
    JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")),
  ).appVersion as string);
// The remote server checks that its deployed version equals the client's build version.
(globalThis as { __ORVLET_VERSION__?: string }).__ORVLET_VERSION__ = RELEASE_VERSION;
const RELEASE_DIR = join(
  REPO_ROOT,
  "packages",
  "desktop",
  "remote-assets",
  "releases",
  RELEASE_VERSION,
);

const { mountRemoteWorkspaceWindow } =
  await import("../packages/ui/test/remoteWorkspaceWindowHarness.row816.tsx");
const { createRemoteBackend } = await import("../packages/server/src/remote/create-backend.ts");
const { connectRemote } = await import("../packages/server/src/remote/connect.ts");
const { resolveDockerCommand } = await import("../packages/server/src/remote/docker-detect.ts");
const { SshKnownHosts } = await import("../packages/shared/src/node.ts");
const shared = await import("../packages/shared/src/index.ts");
const { getOrvletDataRootDir, setDataBaseDir } = await import("../packages/services/src/paths.ts");
const { registerRemoteIpcHandlers } =
  await import("../packages/desktop/src/main/desktopMainIpcRemote.ts");
const { createWindowRemoteConnectionRegistry } =
  await import("../packages/desktop/src/host/windowRemoteConnectionRegistry.ts");
const { describeRemoteWorkspaceIdentityChange } =
  await import("../packages/ui/src/root/reconnectRemoteWorkspaceHistoryEntry.ts");
const { getRemoteWorkspaceSession, registerRemoteWorkspaceSession } =
  await import("../packages/ui/src/store/remoteWorkspaceSessionStore.ts");

const exec = promisify(execFile);
const sshEnabled = process.env.ORVLET_TEST_SSHD === "1" && sshdAvailable && existsSync(RELEASE_DIR);
const dockerEnabled = process.env.ORVLET_TEST_DOCKER === "1";
const dockerShimEnabled = process.env.ORVLET_TEST_DOCKER_SHIM === "1" && existsSync(RELEASE_DIR);

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function waitFor(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Every app run still open, closed when a test ends (also after a failed assertion). */
const openRuns = new Set<{ close(): Promise<void> }>();

async function closeOpenRuns(): Promise<void> {
  for (const run of openRuns) {
    await run.close().catch(() => undefined);
  }
  openRuns.clear();
}

const quietLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** The window's renderer, as Main sees it on every IPC call. */
const WINDOW_SENDER = { id: 1 };

const HOST_KEY_PROMPT_TITLE = /^Trust \[127\.0\.0\.1\]:(\d+)\?$/u;

/**
 * One desktop window across one app run. `answerHostKey` answers the "Trust this host?" dialog for
 * a loopback port and the fingerprint the dialog shows.
 */
async function startAppRun(params: {
  settingsJson: string;
  answerHostKey: (port: number, description: string) => boolean;
}) {
  // The window Host verifies host keys against Orvlet's store under the data root (the same file
  // Main's Forget stored key edits); ~/.ssh and /etc/ssh are not read in this test.
  const knownHosts = new SshKnownHosts({
    orvletStorePath: join(getOrvletDataRootDir(), "ssh", "known_hosts"),
    readOnlyFiles: [],
  });
  const registry = createWindowRemoteConnectionRegistry<IServiceAccessor>({
    createId: randomUUID,
    // The window Host's connection handle (packages/desktop/src/host/index.ts,
    // createWindowRemoteConnectionHandle -> setupRemoteConnection) without its Electron-only wrappers.
    connect: async ({ target, remoteAssets, signal }) => {
      const closeListeners = new Set<
        (event: { exitCode: number | null; signal: string | null }) => void
      >();
      const backend = await createRemoteBackend(target, { hostKeys: { knownHosts }, signal });
      const connection = await connectRemote(backend, {
        ...remoteAssets,
        signal,
        appVersion: RELEASE_VERSION,
        clientId: `row816-${randomUUID()}`,
        deployLockMode: target.kind === "ssh" ? "caller-serialized" : "remote",
        onDidRemoteClose: ({ code }) => {
          for (const listener of closeListeners) listener({ exitCode: code, signal: null });
        },
      });
      return {
        services: connection.services,
        dispose: () => connection.disposeAndWait({ timeoutMs: 10_000 }),
        onDidClose: (listener) => {
          closeListeners.add(listener);
          return { dispose: () => closeListeners.delete(listener) };
        },
      };
    },
  });

  // Stand-in for Main's port attachment: the renderer registers the session's scoped services.
  const deliverServicePort = (remoteSessionId: string) => {
    const session = registry.getSession(remoteSessionId);
    assert.ok(
      session?.workspacePath && session.workspaceIdentity,
      `no logical session ${remoteSessionId}`,
    );
    registerRemoteWorkspaceSession({
      sessionId: remoteSessionId,
      target: structuredClone(shared.stripRemoteTargetSecrets(session.target)),
      services: registry.resolveScopedServices({
        kind: "remote",
        remoteSessionId,
        workspacePath: session.workspacePath,
        workspaceIdentity: session.workspaceIdentity,
      }),
    });
  };
  // Main's real remote IPC handlers; the session manager and Host transport are direct calls.
  registerRemoteIpcHandlers({
    logger: quietLogger,
    createRemoteWorkspaceSession: async (_win, target, requestId, context) => {
      // Host ConnectRemoteWorkspace: no context means the root folder and its identity.
      const workspacePath = context?.workspacePath ?? "/";
      const descriptor = await registry.connect({
        requestId: requestId ?? randomUUID(),
        target,
        remoteAssets: { localAssetReleaseDir: RELEASE_DIR },
        workspacePath,
        workspaceIdentity:
          context?.workspaceIdentity ?? shared.buildRemoteWorkspaceIdentity(workspacePath, target),
      });
      deliverServicePort(descriptor.remoteSessionId);
      return descriptor.remoteSessionId;
    },
    bindRemoteWorkspaceSessionContext: async (sessionId, context) => {
      const session = registry.getSession(sessionId);
      if (!session)
        throw new Error(`Not found a distance workspace session, sessionId=${sessionId}`);
      await registry.bindWorkspaceContext({
        remoteSessionId: sessionId,
        workspacePath: context.workspacePath,
        workspaceIdentity:
          context.workspaceIdentity?.trim() ||
          shared.buildRemoteWorkspaceIdentity(context.workspacePath, session.target),
      });
      deliverServicePort(sessionId);
    },
    disposeRemoteWorkspaceSession: (sessionId) => {
      void registry.disposeSession(sessionId);
    },
    cancelPendingRemoteWorkspaceSessionsForWindow: (_webContentsId, _reason, requestId) => {
      if (requestId) registry.cancelConnect(requestId);
    },
    confirmRendererAttachmentReady: () => undefined,
    isDockerDaemonAvailable: async () => false,
    listAvailableWSLDistros: async () => [],
    listAvailableDockerContainers: async () => [],
    listSSHConfigAliases: async () => [],
  } as Parameters<typeof registerRemoteIpcHandlers>[0]);
  const invokeMain = async <T>(channel: string, payload: unknown): Promise<T> => {
    const handler = mainHandlers.get(channel);
    assert.ok(handler, `Main has no handler for ${channel}`);
    return structuredClone(await handler({ sender: WINDOW_SENDER }, structuredClone(payload))) as T;
  };

  // The preload bridge (packages/desktop/src/preload/index.ts).
  const platform = {
    connectRemote: (target, requestId, context) =>
      invokeMain(shared.PlatformChannels.ConnectRemote, { target, requestId, ...context }),
    cancelPendingRemoteConnection: (requestId) =>
      invokeMain(shared.PlatformChannels.CancelPendingRemoteConnection, { requestId }),
    forgetSshHostKey: (host, port) =>
      invokeMain(shared.PlatformChannels.ForgetSshHostKey, { host, port }),
    bindRemoteWorkspaceSessionContext: (context) =>
      invokeMain(shared.PlatformChannels.BindRemoteWorkspaceSessionContext, context),
    disposeRemoteSession: (sessionId) =>
      invokeMain(shared.PlatformChannels.DisposeRemoteSession, sessionId),
  } satisfies Required<RemoteWorkspacePlatform>;
  const window = await mountRemoteWorkspaceWindow({
    settingsJson: params.settingsJson,
    platform,
    answerConfirmation: (request) => {
      const port = HOST_KEY_PROMPT_TITLE.exec(request.title)?.[1];
      return request.testId === "ssh-host-key-confirm" && port !== undefined
        ? params.answerHostKey(Number(port), request.description ?? "")
        : false;
    },
  });
  let closed = false;
  const run = {
    registry,
    platform,
    window,
    /** The "Trust this host?" dialogs this window asked. */
    hostKeyPrompts: () =>
      window.confirmations.filter((request) => request.testId === "ssh-host-key-confirm"),
    tabFor: window.tabFor,
    savedEntry: window.savedEntry,
    workspaceTabs: window.workspaceTabs,
    reconnect: window.reconnect,
    openFromDialog: window.openFromDialog,
    /** The remote services the renderer uses for this session (its terminal panel included). */
    servicesFor: (remoteSessionId: string): IServiceAccessor => {
      const session = getRemoteWorkspaceSession(remoteSessionId);
      assert.ok(session, `the renderer has no session ${remoteSessionId}`);
      return session.services;
    },
    /** Quit: the window closes and its Host disposes every connection; returns settings.json as written. */
    quit: async (): Promise<string> => {
      const settingsJson = window.settingsJson();
      await run.close();
      return settingsJson;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      openRuns.delete(run);
      await window.unmount();
      await registry.dispose();
    },
  };
  openRuns.add(run);
  return run;
}

type AppRun = Awaited<ReturnType<typeof startAppRun>>;

/**
 * Runs commands in a new remote terminal of `remoteSessionId` and returns its output once they
 * finished. With `keepOpen` the shell stays open (it must then end when its connection closes).
 */
async function runInRemoteShell(
  run: AppRun,
  remoteSessionId: string,
  cwd: string,
  commands: string[],
  options: { keepOpen?: boolean } = {},
): Promise<string> {
  const terminalService = run.servicesFor(remoteSessionId).terminalService;
  const shell = await terminalService.create({ cols: 120, rows: 30, cwd });
  let output = "";
  const subscription = terminalService.onDynamicData(shell.id)((chunk: string) => {
    output += chunk;
  });
  try {
    // The PTY echoes typed lines, so the marker is printed from two arguments: only the shell's
    // own output contains the joined marker.
    const nonce = randomUUID().replaceAll("-", "");
    await terminalService.write({
      id: shell.id,
      data: `${[...commands, `printf '%s%s\\n' ROW816_DONE_ ${nonce}`].join("; ")}\n`,
    });
    await waitFor(
      () => output.includes(`ROW816_DONE_${nonce}`),
      `remote terminal output: ${output.slice(-2000)}`,
      20_000,
    );
    return output;
  } finally {
    subscription.dispose();
    if (!options.keepOpen) await terminalService.dispose({ id: shell.id }).catch(() => undefined);
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const acceptedLogins = (log: string) => log.match(/Accepted publickey/gu)?.length ?? 0;
const EMPTY_SETTINGS = JSON.stringify({ lastWorkspaceSession: [], lastActiveTabIndex: 0 });

test(
  "SSH shells reconnect after restart to their exact identity, never merge equal paths and re-check host keys",
  { skip: !sshEnabled, timeout: 900_000 },
  async () => {
    await withoutSshAgent(async () => {
      const hostA = await startTestSshd();
      const hostB = await startTestSshd();
      const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row816-ssh-")));
      setDataBaseDir(join(root, "orvlet-data-base"));
      try {
        // One folder path, reachable as a local folder and through two SSH hosts (different ports),
        // and a second folder on host A.
        const folder = join(root, "shared", "project");
        const toolsFolder = join(root, "shared", "tools");
        await mkdir(folder, { recursive: true });
        await mkdir(toolsFolder, { recursive: true });
        await writeFile(join(folder, "README.md"), "# Row 816\n");
        await writeFile(join(hostA.home, "host-tag"), "HOST_A\n");
        await writeFile(join(hostB.home, "host-tag"), "HOST_B\n");
        const username = userInfo().username;
        const targetA: RemoteTarget = {
          kind: "ssh",
          host: "127.0.0.1",
          port: hostA.port,
          username,
          privateKeyPath: hostA.clientKey,
        };
        const targetB: RemoteTarget = {
          kind: "ssh",
          host: "127.0.0.1",
          port: hostB.port,
          username,
          privateKeyPath: hostB.clientKey,
        };
        const fingerprints = new Map([
          [hostA.port, await hostA.fingerprint()],
          [hostB.port, await hostB.fingerprint()],
        ]);
        const trustRealKey = (port: number, description: string) => {
          const fingerprint = fingerprints.get(port);
          return Boolean(fingerprint && description.split("\n\n").includes(fingerprint));
        };

        // ---- Run 1: first open from the connection dialog (host A twice, host B once), a local tab,
        // one shell on each host.
        const run1 = await startAppRun({
          settingsJson: EMPTY_SETTINGS,
          answerHostKey: trustRealKey,
        });
        run1.window.tabStoreApi.getState().addTab(folder);
        const startedAt = Date.now();
        const openedA = await run1.openFromDialog(targetA, folder);
        const firstDeployMs = Date.now() - startedAt;
        const openedATools = await run1.openFromDialog(targetA, toolsFolder);
        const openedB = await run1.openFromDialog(targetB, folder);
        assert.equal(run1.hostKeyPrompts().length, 2, "each unknown host key was confirmed once");
        assert.equal(
          new Set([
            openedA.workspaceIdentity,
            openedATools.workspaceIdentity,
            openedB.workspaceIdentity,
          ]).size,
          3,
        );
        assert.equal(run1.workspaceTabs().length, 4);
        const shellA1 = await runInRemoteShell(
          run1,
          openedA.remoteSessionId,
          folder,
          [
            `printf '%s\\n' "$$" > "$HOME/shell-1.pid"`,
            `printf 'ran\\n' >> "$HOME/ran.log"`,
            `pwd > "$HOME/shell-1.cwd"`,
            `cat "$HOME/host-tag"`,
          ],
          { keepOpen: true },
        );
        assert.match(shellA1, /HOST_A/u);
        const shellB1 = await runInRemoteShell(
          run1,
          openedB.remoteSessionId,
          folder,
          [`printf '%s\\n' "$$" > "$HOME/shell-1.pid"`, `cat "$HOME/host-tag"`],
          { keepOpen: true },
        );
        assert.match(shellB1, /HOST_B/u);
        assert.equal((await readFile(join(hostA.home, "shell-1.cwd"), "utf8")).trim(), folder);
        const pidA1 = Number((await readFile(join(hostA.home, "shell-1.pid"), "utf8")).trim());
        const pidB1 = Number((await readFile(join(hostB.home, "shell-1.pid"), "utf8")).trim());
        assert.ok(processIsAlive(pidA1) && processIsAlive(pidB1));
        const settingsAfterRun1 = await run1.quit();
        // Remote shells end with their connection; nothing keeps running for a later replay.
        await waitFor(
          () => !processIsAlive(pidA1) && !processIsAlive(pidB1),
          "the run-1 shells to end after quit",
        );

        const saved = JSON.parse(settingsAfterRun1) as AppSettings;
        assert.doesNotMatch(
          settingsAfterRun1,
          /confirmedHostKeys|SHA256:|printf|ran\.log|"password":/u,
          "no host-key answer, command or secret is saved",
        );
        assert.equal(saved.lastWorkspaceSession?.length, 4);

        // ---- Run 2: restart. Everything comes back disconnected; nothing connects by itself.
        const loginsBefore = { a: acceptedLogins(hostA.log()), b: acceptedLogins(hostB.log()) };
        const run2 = await startAppRun({
          settingsJson: settingsAfterRun1,
          answerHostKey: () => false,
        });
        assert.equal(
          run2.workspaceTabs().length,
          4,
          "local, host A (two folders) and host B stay four workspaces",
        );
        assert.ok(run2.workspaceTabs().every((tab) => !tab.remoteSessionId));
        await sleep(500);
        assert.deepEqual(run2.registry.getStats(), { connectionCount: 0, logicalSessionCount: 0 });
        assert.deepEqual(
          { a: acceptedLogins(hostA.log()), b: acceptedLogins(hostB.log()) },
          loginsBefore,
          "a restart opens no SSH connection",
        );

        // Sidebar Reconnect on host A's project: the stored key is used without a prompt; the
        // restored row gets the session, and host A's other disconnected workspace joins it.
        const restoredTabA = run2.tabFor(openedA.workspaceIdentity);
        const restoredTabATools = run2.tabFor(openedATools.workspaceIdentity);
        assert.ok(restoredTabA && restoredTabATools);
        await run2.reconnect(openedA.workspaceIdentity);
        assert.equal(
          run2.hostKeyPrompts().length,
          0,
          "the stored key is reused; the run-1 confirmation is not",
        );
        const tabA2 = run2.tabFor(openedA.workspaceIdentity);
        const tabATools2 = run2.tabFor(openedATools.workspaceIdentity);
        assert.equal(tabA2?.id, restoredTabA.id);
        assert.equal(tabATools2?.id, restoredTabATools.id);
        assert.ok(tabA2?.remoteSessionId && tabATools2?.remoteSessionId);
        assert.notEqual(tabA2.remoteSessionId, tabATools2.remoteSessionId);
        assert.equal(
          run2.window.tabStoreApi.getState().activeWorkspaceIdentity,
          openedA.workspaceIdentity,
        );
        assert.equal(run2.workspaceTabs().length, 4, "no second tab for the reconnect");
        assert.equal(
          run2.tabFor(openedB.workspaceIdentity)?.remoteSessionId,
          undefined,
          "host B with the same path is not connected",
        );
        assert.equal(
          run2.workspaceTabs().find((tab) => !tab.workspaceIdentity)?.remoteSessionId,
          undefined,
        );
        assert.equal(acceptedLogins(hostB.log()), loginsBefore.b, "host B was never contacted");
        assert.equal(run2.savedEntry(openedA.workspaceIdentity)?.lastConnectionStatus, "connected");
        assert.equal(
          run2.savedEntry(openedATools.workspaceIdentity)?.lastConnectionStatus,
          "connected",
        );
        assert.equal(
          run2.registry.getSession(tabA2.remoteSessionId)?.workspaceIdentity,
          openedA.workspaceIdentity,
        );
        assert.equal(
          run2.registry.getSession(tabATools2.remoteSessionId)?.workspaceIdentity,
          openedATools.workspaceIdentity,
        );

        const shellA2 = await runInRemoteShell(
          run2,
          tabA2.remoteSessionId,
          folder,
          [
            `printf '%s\\n' "$$" > "$HOME/shell-2.pid"`,
            `pwd > "$HOME/shell-2.cwd"`,
            `cat "$HOME/host-tag"`,
            `printf 'ROW816_RAN_COUNT=%s\\n' "$(wc -l < "$HOME/ran.log" | tr -d ' ')"`,
          ],
          { keepOpen: true },
        );
        assert.match(shellA2, /HOST_A/u);
        assert.match(shellA2, /ROW816_RAN_COUNT=1\r?\n/u, "the run-1 command did not run again");
        const pidA2 = Number((await readFile(join(hostA.home, "shell-2.pid"), "utf8")).trim());
        assert.notEqual(pidA2, pidA1, "a new shell, not a resumed one");
        assert.equal((await readFile(join(hostA.home, "shell-2.cwd"), "utf8")).trim(), folder);
        assert.equal(
          existsSync(join(hostB.home, "shell-2.pid")),
          false,
          "the shell did not run on host B",
        );
        const toolsShell = await runInRemoteShell(run2, tabATools2.remoteSessionId, toolsFolder, [
          `pwd`,
          `cat "$HOME/host-tag"`,
        ]);
        assert.match(toolsShell, new RegExp(`${toolsFolder}\\r?\\n`, "u"));
        assert.match(toolsShell, /HOST_A/u);

        // Host B reconnects on its own, under its own identity and session.
        await run2.reconnect(openedB.workspaceIdentity);
        const tabB2 = run2.tabFor(openedB.workspaceIdentity);
        assert.ok(tabB2?.remoteSessionId);
        assert.notEqual(tabB2.remoteSessionId, tabA2.remoteSessionId);
        assert.match(
          await runInRemoteShell(run2, tabB2.remoteSessionId, folder, [`cat "$HOME/host-tag"`]),
          /HOST_B/u,
        );
        const settingsAfterRun2 = await run2.quit();
        await waitFor(() => !processIsAlive(pidA2), "the run-2 shell to end after quit");

        // ---- Run 3: host A's key was replaced while the app was closed. The reconnect is refused
        // before authentication and offers no "trust" prompt; host A's other workspace is not tried.
        await hostA.rotateHostKey();
        const loginsBeforeRotated = acceptedLogins(hostA.log());
        const run3 = await startAppRun({
          settingsJson: settingsAfterRun2,
          answerHostKey: () => true,
        });
        await run3.reconnect(openedA.workspaceIdentity);
        assert.equal(run3.hostKeyPrompts().length, 0, "a changed key is never offered for trust");
        assert.equal(run3.tabFor(openedA.workspaceIdentity)?.remoteSessionId, undefined);
        assert.equal(run3.tabFor(openedATools.workspaceIdentity)?.remoteSessionId, undefined);
        assert.equal(
          acceptedLogins(hostA.log()),
          loginsBeforeRotated,
          "no authentication after the changed key",
        );
        const refusedEntry = run3.savedEntry(openedA.workspaceIdentity);
        assert.equal(refusedEntry?.lastConnectionStatus, "failed");
        assert.match(
          refusedEntry?.lastConnectionError ?? "",
          /host key of \[127\.0\.0\.1\]:\d+ has changed/u,
        );
        assert.doesNotMatch(refusedEntry?.lastConnectionError ?? "", /orvlet-ssh-host-key/u);
        assert.equal(refusedEntry?.workspaceIdentity, openedA.workspaceIdentity);
        // The connection dialog then offers Forget stored key: IPlatformService.forgetSshHostKey -> Main.
        const forgotten = await run3.platform.forgetSshHostKey("127.0.0.1", hostA.port);
        assert.deepEqual(forgotten, { removed: 1 });
        const settingsAfterRun3 = await run3.quit();

        // ---- Run 4: after Forget the host is unknown again: declining connects nothing; confirming
        // the new key reconnects the same identity (and host A's other workspace with it).
        fingerprints.set(hostA.port, await hostA.fingerprint());
        let trust = false;
        const run4 = await startAppRun({
          settingsJson: settingsAfterRun3,
          answerHostKey: (port, description) => trust && trustRealKey(port, description),
        });
        const restoredTabA4 = run4.tabFor(openedA.workspaceIdentity);
        await run4.reconnect(openedA.workspaceIdentity);
        assert.equal(run4.hostKeyPrompts().length, 1);
        assert.ok(run4.hostKeyPrompts()[0]?.description?.includes(fingerprints.get(hostA.port)!));
        assert.equal(run4.tabFor(openedA.workspaceIdentity)?.remoteSessionId, undefined);
        assert.equal(run4.tabFor(openedATools.workspaceIdentity)?.remoteSessionId, undefined);
        assert.equal(
          acceptedLogins(hostA.log()),
          loginsBeforeRotated,
          "declining the prompt authenticates nothing",
        );
        assert.match(
          run4.savedEntry(openedA.workspaceIdentity)?.lastConnectionError ?? "",
          /was not trusted/u,
        );
        trust = true;
        await run4.reconnect(openedA.workspaceIdentity);
        assert.equal(
          run4.hostKeyPrompts().length,
          2,
          "one prompt for this reconnect; host A's other workspace reuses it",
        );
        const tabA4 = run4.tabFor(openedA.workspaceIdentity);
        assert.equal(tabA4?.id, restoredTabA4?.id);
        assert.ok(tabA4?.remoteSessionId);
        assert.ok(run4.tabFor(openedATools.workspaceIdentity)?.remoteSessionId);
        assert.equal(run4.savedEntry(openedA.workspaceIdentity)?.lastConnectionStatus, "connected");
        assert.match(
          await runInRemoteShell(run4, tabA4.remoteSessionId, folder, [`cat "$HOME/host-tag"`]),
          /HOST_A/u,
        );
        const settingsAfterRun4 = await run4.quit();

        // ---- Run 5: the saved folder became a link to another folder. The reconnect refuses to open
        // that other identity and keeps the saved one.
        const movedFolder = join(root, "shared", "project-moved");
        await rename(folder, movedFolder);
        await symlink(movedFolder, folder);
        const run5 = await startAppRun({
          settingsJson: settingsAfterRun4,
          answerHostKey: () => false,
        });
        await run5.reconnect(openedB.workspaceIdentity);
        assert.equal(run5.tabFor(openedB.workspaceIdentity)?.remoteSessionId, undefined);
        assert.equal(run5.workspaceTabs().length, 4, "no tab for the other folder");
        assert.equal(
          run5.workspaceTabs().some((tab) => tab.workspacePath === movedFolder),
          false,
        );
        assert.equal(
          run5.savedEntry(openedB.workspaceIdentity)?.lastConnectionError,
          describeRemoteWorkspaceIdentityChange(folder, movedFolder),
        );
        assert.equal(
          run5.savedEntry(openedB.workspaceIdentity)?.workspaceIdentity,
          openedB.workspaceIdentity,
        );
        await waitFor(
          () => run5.registry.getStats().logicalSessionCount === 0,
          "the new session to be closed through Main",
        );
        assert.equal(getRemoteWorkspaceSession(tabB2.remoteSessionId), null);
        await run5.quit();

        console.log(
          `[row816] release ${RELEASE_VERSION}; first SSH open with deploy ${firstDeployMs} ms; hosts on ports ${hostA.port} and ${hostB.port}`,
        );
      } finally {
        await closeOpenRuns();
        setDataBaseDir(null);
        await hostA.stop();
        await hostB.stop();
        await rm(root, { recursive: true, force: true });
      }
    });
  },
);

/** A container runtime for the container test: the real Docker CLI, or the folder-backed stand-in. */
interface ContainerRuntime {
  label: string;
  start(name: string): Promise<{
    home: () => Promise<string>;
    exec: (command: string) => Promise<string>;
    /** Command lines of the Orvlet remote servers running for this container. */
    serverProcesses: () => Promise<string[]>;
  }>;
  dispose(): Promise<void>;
}

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

async function realDockerRuntime(): Promise<ContainerRuntime> {
  const image = process.env.ORVLET_TEST_DOCKER_IMAGE?.trim();
  assert.ok(image, "Set ORVLET_TEST_DOCKER_IMAGE to a Linux image already present on this machine");
  const docker = async (args: string[]) =>
    (await exec(resolveDockerCommand(), args, { encoding: "utf8", maxBuffer: 1024 * 1024 })).stdout;
  assert.ok(
    (await docker(["image", "inspect", image, "--format", "{{.Id}}"])).trim(),
    `image ${image} is not available locally`,
  );
  const started: string[] = [];
  return {
    label: `Docker image ${image}`,
    start: async (name) => {
      await docker([
        "run",
        "--detach",
        "--rm",
        "--pull=never",
        "--network=none",
        "--name",
        name,
        "--entrypoint",
        "sh",
        image,
        "-lc",
        "mkdir -p /srv/row816/project && while :; do sleep 1; done",
      ]);
      started.push(name);
      const run = (command: string) => docker(["exec", name, "sh", "-lc", command]);
      // The pattern is split by quotes so this shell's own command line does not match it.
      const serverProcesses = async () =>
        lines(
          await run(
            `for d in /proc/[0-9]*; do c=$(tr '\\000' ' ' < "$d/cmdline" 2>/dev/null) || continue; case "$c" in *orvlet-server"".cjs*) printf '%s\\n' "$c" ;; esac; done`,
          ),
        );
      return { home: async () => (await run("printf %s ~")).trim(), exec: run, serverProcesses };
    },
    dispose: async () => {
      for (const name of started)
        await docker(["stop", "--time", "5", name]).catch(() => undefined);
    },
  };
}

/** The `docker` stand-in: each "container" is a folder on this Mac with its own HOME (no isolation). */
async function dockerShimRuntime(root: string): Promise<ContainerRuntime> {
  const bin = join(root, "bin");
  await mkdir(join(root, "containers"), { recursive: true });
  await mkdir(bin, { recursive: true });
  const script = join(bin, "docker");
  await writeFile(
    script,
    [
      "#!/bin/sh",
      "# Row 816 test stand-in for the docker CLI. Containers are folders; exec runs on this Mac.",
      `root='${join(root, "containers")}'`,
      'case "$1" in',
      "  version) printf '27.0.0-row816-stand-in\\n' ;;",
      '  ps) for dir in "$root"/*; do [ -d "$dir" ] || continue; name=$(basename "$dir"); state=$(cat "$dir/state");',
      '      printf \'{"ID":"%s","Image":"row816-stand-in","Names":"%s","State":"%s","Status":"%s"}\\n\' "$(cat "$dir/id")" "$name" "$state" "$state"; done ;;',
      '  exec) shift; [ "$1" = "-i" ] && shift; dir="$root/$1"; shift;',
      '    [ -d "$dir" ] || { echo "Error: No such container" >&2; exit 1; };',
      '    [ "$(cat "$dir/state")" = running ] || { echo "Error: container is not running" >&2; exit 1; };',
      '    cd "$dir/home" && exec env HOME="$dir/home" ZDOTDIR="$dir/home" HISTFILE="$dir/home/.shell_history" "$@" ;;',
      '  *) echo "unsupported docker command: $*" >&2; exit 2 ;;',
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(script, 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath ?? ""}`;
  assert.equal(resolveDockerCommand(), script);
  return {
    label: "docker CLI stand-in (folders on this Mac)",
    start: async (name) => {
      const dir = join(root, "containers", name);
      await mkdir(join(dir, "home"), { recursive: true });
      await writeFile(join(dir, "id"), randomUUID().replaceAll("-", ""));
      await writeFile(join(dir, "state"), "running");
      const run = async (command: string) =>
        (await exec(script, ["exec", name, "sh", "-lc", command], { encoding: "utf8" })).stdout;
      const serverScript = join(dir, "home", ".orvlet", "server", "orvlet-server.cjs");
      const serverProcesses = async () =>
        lines(
          (await exec("ps", ["-axo", "command"], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }))
            .stdout,
        ).filter((line) => line.includes(serverScript));
      return { home: async () => join(dir, "home"), exec: run, serverProcesses };
    },
    dispose: async () => {
      process.env.PATH = savedPath;
    },
  };
}

async function containerShellsReconnect(
  runtime: ContainerRuntime,
  root: string,
  folder: string,
): Promise<void> {
  const suffix = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const names = [`orvlet-row816-alpha-${suffix}`, `orvlet-row816-beta-${suffix}`];
  const containers = [];
  for (const name of names) {
    const container = await runtime.start(name);
    await container.exec(
      `mkdir -p '${folder}' && printf '%s\\n' '${name}' > "$HOME/container-tag"`,
    );
    containers.push(container);
  }
  const [alpha, beta] = containers as [(typeof containers)[0], (typeof containers)[0]];
  const targetAlpha: RemoteTarget = { kind: "docker", container: names[0]! };
  const targetBeta: RemoteTarget = { kind: "docker", container: names[1]! };

  // Run 1: open both containers at the same folder path; one shell in alpha.
  const run1 = await startAppRun({ settingsJson: EMPTY_SETTINGS, answerHostKey: () => false });
  const openedAlpha = await run1.openFromDialog(targetAlpha, folder);
  const openedBeta = await run1.openFromDialog(targetBeta, folder);
  assert.notEqual(openedAlpha.workspaceIdentity, openedBeta.workspaceIdentity);
  assert.match(openedAlpha.workspaceIdentity, /^remote:docker:orvlet-row816-alpha-/u);
  const shell1 = await runInRemoteShell(
    run1,
    openedAlpha.remoteSessionId,
    folder,
    [
      `printf '%s\\n' "$$" > "$HOME/shell-1.pid"`,
      `printf 'ran\\n' >> "$HOME/ran.log"`,
      `cat "$HOME/container-tag"`,
    ],
    { keepOpen: true },
  );
  assert.match(shell1, new RegExp(names[0]!, "u"));
  const pid1 = (await alpha.exec(`cat "$HOME/shell-1.pid"`)).trim();
  assert.equal(
    (await alpha.serverProcesses()).length,
    1,
    "one Orvlet remote server runs for the container",
  );
  const settingsAfterRun1 = await run1.quit();
  await waitFor(
    async () =>
      (await alpha.exec(`kill -0 ${pid1} 2>/dev/null && echo alive || echo gone`)).trim() ===
      "gone",
    "the run-1 container shell to end after quit",
  );
  await waitFor(
    async () =>
      (await alpha.serverProcesses()).length === 0 && (await beta.serverProcesses()).length === 0,
    "the remote servers to end after quit",
  );

  // Run 2: restart, reconnect alpha only. Beta (same path) stays disconnected.
  const run2 = await startAppRun({ settingsJson: settingsAfterRun1, answerHostKey: () => false });
  assert.equal(run2.workspaceTabs().length, 2);
  assert.deepEqual(run2.registry.getStats(), { connectionCount: 0, logicalSessionCount: 0 });
  const restoredAlpha = run2.tabFor(openedAlpha.workspaceIdentity);
  await run2.reconnect(openedAlpha.workspaceIdentity);
  assert.equal(run2.savedEntry(openedAlpha.workspaceIdentity)?.lastConnectionStatus, "connected");
  assert.equal(run2.savedEntry(openedAlpha.workspaceIdentity)?.lastConnectionError, undefined);
  const alpha2 = run2.tabFor(openedAlpha.workspaceIdentity);
  assert.equal(alpha2?.id, restoredAlpha?.id);
  assert.ok(alpha2?.remoteSessionId);
  assert.equal(
    run2.tabFor(openedBeta.workspaceIdentity)?.remoteSessionId,
    undefined,
    "the other container is not connected",
  );
  assert.equal(run2.registry.getStats().logicalSessionCount, 1);
  const shell2 = await runInRemoteShell(run2, alpha2.remoteSessionId, folder, [
    `printf '%s\\n' "$$" > "$HOME/shell-2.pid"`,
    `pwd > "$HOME/shell-2.cwd"`,
    `cat "$HOME/container-tag"`,
    `printf 'ROW816_RAN_COUNT=%s\\n' "$(wc -l < "$HOME/ran.log" | tr -d ' ')"`,
  ]);
  assert.match(shell2, new RegExp(names[0]!, "u"));
  assert.match(shell2, /ROW816_RAN_COUNT=1\r?\n/u, "the run-1 command did not run again");
  assert.notEqual((await alpha.exec(`cat "$HOME/shell-2.pid"`)).trim(), pid1);
  assert.equal((await alpha.exec(`cat "$HOME/shell-2.cwd"`)).trim(), folder);
  assert.equal(
    (await beta.exec(`test -e "$HOME/shell-2.pid" && echo yes || echo no`)).trim(),
    "no",
  );
  await run2.reconnect(openedBeta.workspaceIdentity);
  const beta2 = run2.tabFor(openedBeta.workspaceIdentity);
  assert.ok(beta2?.remoteSessionId && beta2.remoteSessionId !== alpha2.remoteSessionId);
  assert.match(
    await runInRemoteShell(run2, beta2.remoteSessionId, folder, [`cat "$HOME/container-tag"`]),
    new RegExp(names[1]!, "u"),
  );
  await run2.quit();
}

test(
  "container shells reconnect after restart to their exact identity (real Docker)",
  { skip: !dockerEnabled, timeout: 900_000 },
  async () => {
    assert.ok(
      existsSync(RELEASE_DIR),
      `Build the local remote asset release first: ${RELEASE_DIR}`,
    );
    const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row816-docker-")));
    setDataBaseDir(join(root, "orvlet-data-base"));
    const runtime = await realDockerRuntime();
    try {
      await containerShellsReconnect(runtime, root, "/srv/row816/project");
    } finally {
      await closeOpenRuns();
      setDataBaseDir(null);
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "the Docker connection path reconnects after restart to its exact identity (docker CLI stand-in, not container isolation)",
  { skip: !dockerShimEnabled, timeout: 900_000 },
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row816-docker-shim-")));
    setDataBaseDir(join(root, "orvlet-data-base"));
    const runtime = await dockerShimRuntime(root);
    try {
      const folder = join(root, "workspace", "project");
      await mkdir(folder, { recursive: true });
      await containerShellsReconnect(runtime, root, folder);
      const entries = await readdir(join(root, "containers"));
      assert.equal(entries.length, 2);
    } finally {
      await closeOpenRuns();
      setDataBaseDir(null);
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
);
