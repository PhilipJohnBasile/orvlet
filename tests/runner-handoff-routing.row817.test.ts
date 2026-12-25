// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/runner-handoff-routing.row817.test.ts
// Ledger row 817, specs/cloud-runner-sessions.md "Desktop: Move to runner", step 3: the dialog's copy
// reaches the window Host's copy service on the runner's SSH connection through the production
// pieces of a desktop window, in their production order: the Host registers the service on the SSH
// connection's services (registerRunnerHandoffHostService with the Host's local task check) and
// exposes that scope on a ChannelServer over a MessagePort with the per-attachment override
// (runnerHandoffChannelOverride); the renderer turns the port into RemoteServiceAccess, merges it with
// the window's own (local scope) services exactly as main.tsx does (buildRemoteWorkspaceSessionServices
// with the session target) and registers it in the remote workspace session store; the rendered
// "Move to a runner" dialog copies through that session (copyProjectOverRunnerSession). The window's
// own scope never registers the channel, so a copy routed there would time out. The runner is
// /bin/sh on this Mac with a scratch home (tests/support/runnerShellBackend.ts).
import { testDom } from "../packages/ui/test/domGlobals.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { RemoteTarget, RemoteWorkspaceSessionEntry } from "../packages/shared/src/index.ts";
import type { IServiceAccessor, RunnerHandoffCopyRequest } from "../packages/services/src/index.ts";
import { runnerShellBackend } from "./support/runnerShellBackend.ts";

Object.assign(globalThis, { React });

const { ChannelServer, MessagePortProtocol } = await import("../packages/rpc/src/index.ts");
const { ServiceCollection } = await import("../packages/services/src/collection.ts");
const { createMessagePortServiceConnection } = await import("../packages/client/src/messageport.ts");
const { buildRemoteWorkspaceSessionServices } = await import("../packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts");
const { createLocalTaskCheck, registerRunnerHandoffHostService, runnerHandoffChannelOverride } = await import(
  "../packages/desktop/src/host/runnerHandoffHost.ts"
);
const { IRunnerHandoffService } = await import("../packages/services/src/runner-handoff/runnerHandoff.ts");
const { buildRemoteWorkspaceIdentity } = await import("../packages/shared/src/index.ts");
const { ServiceProvider } = await import("../packages/ui/src/hooks/useServices.js");
const { TabStoreProvider, useTabStoreApi } = await import("../packages/ui/src/store/TabStoreProvider.js");
const { registerRemoteWorkspaceSession, unregisterRemoteWorkspaceSession, getRemoteWorkspaceSession } = await import(
  "../packages/ui/src/store/remoteWorkspaceSessionStore.ts"
);
const { MoveToRunnerDialogHost } = await import("../packages/ui/src/runner-handoff/MoveToRunnerDialog.js");
const { requestMoveTaskToRunner } = await import("../packages/ui/src/runner-handoff/moveToRunnerRequests.js");
const { copyProjectOverRunnerSession, RUNNER_CONNECTION_CANNOT_RECEIVE } = await import(
  "../packages/ui/src/runner-handoff/runnerHandoffCopy.ts"
);
const { addSuggestedTaskStartListener } = await import("../packages/ui/src/lib/suggestedTaskStart.js");

const exec = promisify(execFile);
const GIT_IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false"];
const TASK = "task1234-abcd";

type HostServices = InstanceType<typeof ServiceCollection>;

/**
 * One Host scope attached to the renderer as the window Host does it (exposeServicesOnMessagePort):
 * a ChannelServer on a MessagePort with the attachment's overrides, and the renderer's
 * RemoteServiceAccess for the other end.
 */
function attachHostScope(services: HostServices, clientMode = "desktop-continuous") {
  const { port1, port2 } = new MessageChannel();
  const protocol = new MessagePortProtocol(port1 as never);
  const server = new ChannelServer(protocol, "host", 1000);
  const overrides = new Map<string, unknown>();
  const runnerHandoffOverride = runnerHandoffChannelOverride(clientMode);
  if (runnerHandoffOverride) overrides.set(IRunnerHandoffService.channelName, runnerHandoffOverride);
  services.exposeOnChannelServer(server, overrides);
  const renderer = createMessagePortServiceConnection(port2 as never);
  return {
    services: renderer.services as IServiceAccessor,
    dispose: () => {
      renderer.dispose();
      server.dispose();
      protocol.disconnect();
      port1.close();
      port2.close();
    },
  };
}

async function project(t: { after(callback: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "runner-handoff-routing-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "runner-home");
  const workspace = join(root, "app");
  await mkdir(home);
  await mkdir(join(workspace, "src"), { recursive: true });
  await exec("git", ["init", "-q", "-b", "main"], { cwd: workspace });
  await writeFile(join(workspace, "src", "app.ts"), "export const answer = 1;\n");
  await exec("git", [...GIT_IDENTITY, "add", "-A"], { cwd: workspace });
  await exec("git", [...GIT_IDENTITY, "commit", "-q", "-m", "initial"], { cwd: workspace });
  await writeFile(join(workspace, "src", "app.ts"), "export const answer = 42; // uncommitted\n");
  await writeFile(join(workspace, ".env"), "API_TOKEN=stays-on-this-mac\n");
  return { home, workspace };
}

const settle = (ms = 20) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
async function waitFor(read: () => boolean, label: string) {
  for (let index = 0; index < 500; index += 1) {
    if (read()) return;
    await settle();
  }
  assert.fail(`Timed out: ${label}`);
}
const doc = () => testDom.window.document;
const byTestId = (id: string) => doc().querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

test("Move in the dialog copies through the SSH session's own Host connection, never the window's own scope", async (t) => {
  const { home, workspace } = await project(t);
  const runner = runnerShellBackend(home);
  const hostLog: string[] = [];
  // The window's own (local scope) Host services: no copy service is registered there.
  const local = attachHostScope(new ServiceCollection());
  const sshConnection = new ServiceCollection();
  const sshTarget: RemoteTarget = { kind: "ssh", host: "build.example", port: 22, username: "dev" };
  assert.equal(
    registerRunnerHandoffHostService(sshConnection, sshTarget, runner.backend, {
      // The Host's own task index knows the local task being moved.
      isLocalTask: createLocalTaskCheck(() => ({
        getTaskMeta: async ({ workspacePath, taskId }) =>
          (workspacePath === workspace && taskId === TASK ? { taskId, workspacePath } : null) as never,
      })),
      log: (line) => hostLog.push(line),
    }),
    true,
  );
  const attachments: Array<{ dispose(): void }> = [local];
  t.after(() => {
    unregisterRemoteWorkspaceSession("remote-1");
    for (const attachment of attachments) attachment.dispose();
  });

  const entry: RemoteWorkspaceSessionEntry = {
    kind: "remote",
    workspacePath: "/home/dev/existing",
    workspaceIdentity: "remote:ssh:build.example:22:dev:/home/dev/existing",
    target: { kind: "ssh", host: "build.example", port: 22, username: "dev" },
    lastOpenedAt: 1,
    lastConnectionStatus: "connected",
  };
  const windowServices = {
    orvletAgentService: {
      readSession: async () => ({
        session: { title: "Fix the parser" },
        messages: [{ info: { role: "user" }, parts: [{ type: "text", text: "Fix the parser [[MARK]]" }] }],
      }),
    },
    credentialService: { load: async () => null },
  } as unknown as IServiceAccessor;
  const calls: string[] = [];
  let tabStore: ReturnType<typeof useTabStoreApi> | null = null;
  function CaptureTabStore() {
    tabStore = useTabStoreApi();
    return null;
  }
  const started: Array<{ workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string; prompt: string }> = [];
  const removeStart = addSuggestedTaskStartListener((request) => {
    started.push(request);
    return true;
  });
  t.after(removeStart);
  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () => {
    root.render(
      React.createElement(
        ServiceProvider,
        { services: windowServices },
        React.createElement(
          TabStoreProvider,
          null,
          React.createElement(CaptureTabStore),
          React.createElement(MoveToRunnerDialogHost, {
            remoteWorkspaceSessions: [entry],
            // IPlatformService.connectRemote: Main asks the Host to connect, then hands the renderer a
            // MessagePort for the new session, which the renderer registers (main.tsx
            // registerRemoteWorkspaceServicePort).
            connectRemote: async (target: RemoteTarget) => {
              calls.push("connect");
              const remote = attachHostScope(sshConnection);
              attachments.push(remote);
              registerRemoteWorkspaceSession({
                sessionId: "remote-1",
                target,
                services: buildRemoteWorkspaceSessionServices(local.services, remote.services, target),
                dispose: () => remote.dispose(),
              });
              return "remote-1";
            },
            selectRemoteProject: async (sessionId: string, path: string) => {
              calls.push(`select ${path}`);
              tabStore!.getState().addTab(path, {
                remoteSessionId: sessionId,
                workspaceIdentity: buildRemoteWorkspaceIdentity(path, sshTarget),
              });
            },
            cancelRemoteSession: async (sessionId: string) => {
              calls.push(`cancel ${sessionId}`);
              unregisterRemoteWorkspaceSession(sessionId);
            },
          }),
        ),
      ),
    );
  });

  await act(async () => {
    requestMoveTaskToRunner({ taskId: TASK, workspacePath: workspace, title: "Fix the parser" });
  });
  await waitFor(() => Boolean(byTestId("move-to-runner-confirm")), "the dialog");
  const startedAt = Date.now();
  await act(async () => byTestId("move-to-runner-confirm")!.click());
  await waitFor(() => !byTestId("move-to-runner-dialog") || Boolean(byTestId("move-to-runner-error")), "the move to finish");
  assert.equal(byTestId("move-to-runner-error")?.textContent ?? null, null, "the move did not fail");
  assert.ok(Date.now() - startedAt < 10_000);

  const runnerFolder = await realpath(join(home, "orvlet-runner", "app-task1234"));
  assert.deepEqual(calls, ["connect", `select ${runnerFolder}`]);
  assert.equal(await readFile(join(runnerFolder, "src", "app.ts"), "utf8"), "export const answer = 42; // uncommitted\n");
  assert.deepEqual(await readdir(runnerFolder), ["src"], "no .env and no .git on the runner");
  assert.equal(hostLog.length, 1, "the SSH connection's Host service did the copy");
  assert.equal(runner.uploads.length, 1);
  assert.equal(started.length, 1);
  assert.equal(started[0]!.workspaceIdentity, buildRemoteWorkspaceIdentity(runnerFolder, sshTarget));
  assert.equal(started[0]!.remoteSessionId, "remote-1");
  assert.match(started[0]!.prompt, /Fix the parser \[\[MARK\]\]/u);
  // The window's own scope has a proxy for the channel but never serves it; the session keeps the SSH one.
  assert.ok(local.services.runnerHandoffService, "every RemoteServiceAccess scope creates the proxy");
  assert.notEqual(getRemoteWorkspaceSession("remote-1")?.services.runnerHandoffService, local.services.runnerHandoffService);
});

test("a remote session that is not SSH has no copy service; the copy step refuses at once", async (t) => {
  const local = attachHostScope(new ServiceCollection());
  // Even if a Host scope of another target answered the channel, the renderer never keeps it.
  const docker = new ServiceCollection();
  docker.register(IRunnerHandoffService, { copyLocalProject: async () => assert.fail("never reached") });
  const remote = attachHostScope(docker);
  const dockerTarget = { kind: "docker", container: "dev" } as RemoteTarget;
  t.after(() => {
    unregisterRemoteWorkspaceSession("docker-1");
    remote.dispose();
    local.dispose();
  });
  registerRemoteWorkspaceSession({
    sessionId: "docker-1",
    target: dockerTarget,
    services: buildRemoteWorkspaceSessionServices(local.services, remote.services, dockerTarget),
  });
  assert.equal(getRemoteWorkspaceSession("docker-1")?.services.runnerHandoffService, undefined);
  const request: RunnerHandoffCopyRequest = { localWorkspacePath: "/Users/me/app", sourceTaskId: TASK, runnerParentPath: "~/runs", folderName: "app-1" };
  const startedAt = Date.now();
  await assert.rejects(copyProjectOverRunnerSession("docker-1", request), { message: RUNNER_CONNECTION_CANNOT_RECEIVE });
  await assert.rejects(copyProjectOverRunnerSession("no-such-session", request), { message: RUNNER_CONNECTION_CANNOT_RECEIVE });
  assert.ok(Date.now() - startedAt < 500, "no channel timeout");
  assert.equal(RUNNER_CONNECTION_CANNOT_RECEIVE, "This connection cannot receive a project. Reconnect and try again.");
});

test("a web remote attachment of the SSH connection reaches only a refusal", async (t) => {
  const { home, workspace } = await project(t);
  const runner = runnerShellBackend(home);
  const sshConnection = new ServiceCollection();
  const sshTarget: RemoteTarget = { kind: "ssh", host: "build.example", port: 22, username: "dev" };
  registerRunnerHandoffHostService(sshConnection, sshTarget, runner.backend, {
    isLocalTask: async () => true,
  });
  const local = attachHostScope(new ServiceCollection(), "web-remote-replayable");
  const remote = attachHostScope(sshConnection, "web-remote-replayable");
  t.after(() => {
    unregisterRemoteWorkspaceSession("web-1");
    remote.dispose();
    local.dispose();
  });
  registerRemoteWorkspaceSession({
    sessionId: "web-1",
    target: sshTarget,
    services: buildRemoteWorkspaceSessionServices(local.services, remote.services, sshTarget),
  });
  await assert.rejects(
    copyProjectOverRunnerSession("web-1", { localWorkspacePath: workspace, sourceTaskId: TASK, runnerParentPath: "~/runs", folderName: "app-1" }),
    { message: "Moving a task to a runner is available in the desktop app only." },
  );
  assert.deepEqual(runner.commands, [], "nothing ran on the runner");
});
