// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/moveToRunnerDialog.row817.test.tsx
// Ledger row 817, specs/cloud-runner-sessions.md "Desktop: Move to runner": the task menu offers
// "Move to runner…" while a window host is mounted; the dialog lists the saved SSH hosts, previews the
// new folder, refuses a bad folder before anything runs, and Move connects (credentials from the
// secure store), copies through the connection's service, opens the folder and starts one task in the
// runner identity. A failed copy shows its reason in the dialog and closes the connection.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, RunnerHandoffCopyRequest } from "@orvlet/services";
import type { RemoteTarget, RemoteWorkspaceSessionEntry } from "@orvlet/shared";

Object.assign(globalThis, { React });

const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { TabStoreProvider, useTabStoreApi } = await import("../src/store/TabStoreProvider.js");
const { useRemoteWorkspaceSessionStore } = await import("../src/store/remoteWorkspaceSessionStore.js");
const { MoveToRunnerDialogHost } = await import("../src/runner-handoff/MoveToRunnerDialog.js");
const { requestMoveTaskToRunner } = await import("../src/runner-handoff/moveToRunnerRequests.js");
const { ReplayAndTerminalMenuItems } = await import("../src/replay/ReplayAndTerminalMenuItems.js");
const { addSuggestedTaskStartListener } = await import("../src/lib/suggestedTaskStart.js");
const { buildRemoteWorkspaceIdentity } = await import("@orvlet/shared");

const settle = (ms = 20) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
async function waitFor(read: () => boolean, label: string) {
  for (let index = 0; index < 250; index += 1) {
    if (read()) return;
    await settle();
  }
  assert.fail(`Timed out: ${label}`);
}
const doc = () => testDom.window.document;
const byTestId = (id: string) => doc().querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = (element: Element | null) => act(async () => (element as HTMLElement).click());
async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

const sshEntry: RemoteWorkspaceSessionEntry = {
  kind: "remote",
  workspacePath: "/home/dev/existing",
  workspaceIdentity: "remote:ssh:build.example:22:dev:/home/dev/existing",
  target: { kind: "ssh", host: "build.example", port: 22, username: "dev", passwordCredentialKey: "ssh-password:build" },
  lastOpenedAt: 1,
  lastConnectionStatus: "connected",
};
const remotePath = "/home/dev/orvlet-runner/app-task1234";
const runnerIdentity = buildRemoteWorkspaceIdentity(remotePath, { kind: "ssh", host: "build.example", port: 22, username: "dev" });

function mount(options: { entries: RemoteWorkspaceSessionEntry[]; failCopy?: boolean }) {
  const calls: string[] = [];
  const copies: RunnerHandoffCopyRequest[] = [];
  const connectedTargets: RemoteTarget[] = [];
  let tabStore: ReturnType<typeof useTabStoreApi> | null = null;
  const services = {
    orvletAgentService: {
      readSession: async () => {
        calls.push("read");
        return { session: { title: "Fix the parser" }, messages: [{ info: { role: "user" }, parts: [{ type: "text", text: "Fix the parser [[MARK]]" }] }] };
      },
    },
    credentialService: {
      load: async (key: string) => {
        calls.push(`credential ${key}`);
        return key === "ssh-password:build" ? "secret-from-keychain" : null;
      },
    },
  } as unknown as IServiceAccessor;
  function CaptureTabStore() {
    tabStore = useTabStoreApi();
    return null;
  }
  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const root = createRoot(container);
  const render = () =>
    act(async () => {
      root.render(
        <ServiceProvider services={services}>
          <TabStoreProvider>
            <CaptureTabStore />
            <MoveToRunnerDialogHost
              remoteWorkspaceSessions={options.entries}
              connectRemote={async (target) => {
                calls.push("connect");
                connectedTargets.push(target);
                useRemoteWorkspaceSessionStore.getState().registerSession({
                  sessionId: "remote-1",
                  target,
                  services: {
                    runnerHandoffService: {
                      // Since row 1674 the dialog asks for the Git-state move; this Host answers with
                      // a copy, as a Host does for a repository without a commit.
                      moveLocalProject: async (request: RunnerHandoffCopyRequest) => {
                        calls.push("copy");
                        copies.push(request);
                        if (options.failCopy) throw new Error("The runner already has ~/orvlet-runner/app-task1234. Remove or rename it there, or choose another folder.");
                        return { remotePath, copiedFiles: 3, archiveBytes: 2048, skippedSecretFiles: [".env"], skippedNestedRepositories: [] };
                      },
                    },
                  } as unknown as IServiceAccessor,
                });
                return "remote-1";
              }}
              selectRemoteProject={async (sessionId, path) => {
                calls.push(`select ${path}`);
                tabStore!.getState().addTab(path, { remoteSessionId: sessionId, workspaceIdentity: runnerIdentity });
              }}
              cancelRemoteSession={async (sessionId) => {
                calls.push(`cancel ${sessionId}`);
                useRemoteWorkspaceSessionStore.getState().unregisterSession(sessionId);
              }}
            />
          </TabStoreProvider>
        </ServiceProvider>,
      );
    });
  return {
    calls,
    copies,
    connectedTargets,
    render,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
      useRemoteWorkspaceSessionStore.getState().unregisterSession("remote-1");
    },
  };
}

test("the task menu offers Move to runner when a handler is given", async () => {
  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const root = createRoot(container);
  const selected: string[] = [];
  const Item = ({ children, onSelect, ...rest }: { children: React.ReactNode; onSelect?: () => void; "data-testid"?: string }) => (
    <button type="button" data-testid={rest["data-testid"]} onClick={onSelect}>
      {children}
    </button>
  );
  await act(async () => root.render(<ReplayAndTerminalMenuItems Item={Item} disabled={false} onMoveToRunner={() => selected.push("move")} />));
  const entry = byTestId("task-menu-move-to-runner");
  assert.equal(entry?.textContent, "Move to runner…");
  await click(entry);
  assert.deepEqual(selected, ["move"]);
  await act(async () => root.render(<ReplayAndTerminalMenuItems Item={Item} disabled={false} />));
  assert.equal(byTestId("task-menu-move-to-runner"), null, "no entry without a handler (remote task, running task or no window host)");
  await act(async () => root.unmount());
  container.remove();
});

test("Move copies to a new runner folder and starts one task in the runner identity", async () => {
  const app = mount({ entries: [sshEntry] });
  await app.render();
  const started: unknown[] = [];
  const removeStart = addSuggestedTaskStartListener((request) => {
    started.push(request);
    return true;
  });
  try {
    let handled = false;
    await act(async () => {
      handled = requestMoveTaskToRunner({ taskId: "task1234-abcd", workspacePath: "/Users/me/app", title: "Fix the parser" });
    });
    assert.equal(handled, true, "the window host took the request");
    await waitFor(() => Boolean(byTestId("move-to-runner-dialog")), "the dialog");
    assert.match(byTestId("move-to-runner-dialog")!.textContent ?? "", /Move to a runner/u);
    assert.match(byTestId("move-to-runner-host")!.textContent ?? "", /dev@build\.example/u);
    const folder = byTestId("move-to-runner-folder") as HTMLInputElement;
    assert.equal(folder.value, "~/orvlet-runner");
    assert.match(byTestId("move-to-runner-dialog")!.textContent ?? "", /A new folder ~\/orvlet-runner\/app-task1234 is created there\./u);
    assert.equal(byTestId("move-to-runner-secrets")?.getAttribute("aria-checked") ?? byTestId("move-to-runner-secrets")?.getAttribute("data-state"), "false");

    // A bad folder is refused before anything runs.
    await typeInto(folder, "runs");
    assert.match(byTestId("move-to-runner-dialog")!.textContent ?? "", /absolute path for the folder on the runner/u);
    assert.equal((byTestId("move-to-runner-confirm") as HTMLButtonElement).disabled, true);
    await typeInto(folder, "~/orvlet-runner");
    assert.equal((byTestId("move-to-runner-confirm") as HTMLButtonElement).disabled, false);

    await click(byTestId("move-to-runner-confirm"));
    await waitFor(() => !byTestId("move-to-runner-dialog"), "the dialog to close after the move");
    assert.deepEqual(app.calls, ["read", "credential ssh-password:build", "connect", "copy", `select ${remotePath}`]);
    assert.equal((app.connectedTargets[0] as { password?: string }).password, "secret-from-keychain", "the saved password comes from the secure store");
    assert.deepEqual(app.copies, [{ localWorkspacePath: "/Users/me/app", sourceTaskId: "task1234-abcd", runnerParentPath: "~/orvlet-runner", folderName: "app-task1234", includeSecretFiles: false }]);
    assert.equal(started.length, 1);
    const request = started[0] as { workspacePath: string; workspaceIdentity: string; remoteSessionId: string; prompt: string; submit?: boolean };
    assert.equal(request.workspacePath, remotePath);
    assert.equal(request.workspaceIdentity, runnerIdentity);
    assert.equal(request.remoteSessionId, "remote-1");
    assert.match(request.prompt, /Fix the parser \[\[MARK\]\]/u);
  } finally {
    removeStart();
    await app.unmount();
  }
});

test("a failed copy keeps the dialog open with the reason and closes the connection", async () => {
  const app = mount({ entries: [sshEntry], failCopy: true });
  await app.render();
  const started: unknown[] = [];
  const removeStart = addSuggestedTaskStartListener((request) => {
    started.push(request);
    return true;
  });
  try {
    await act(async () => {
      requestMoveTaskToRunner({ taskId: "task1234-abcd", workspacePath: "/Users/me/app" });
    });
    await waitFor(() => Boolean(byTestId("move-to-runner-confirm")), "the dialog");
    await click(byTestId("move-to-runner-confirm"));
    await waitFor(() => Boolean(byTestId("move-to-runner-error")), "the error");
    assert.equal(
      byTestId("move-to-runner-error")!.textContent,
      "Could not copy app to dev@build.example: The runner already has ~/orvlet-runner/app-task1234. Remove or rename it there, or choose another folder.",
    );
    assert.ok(app.calls.includes("cancel remote-1"));
    assert.ok(!app.calls.some((call) => call.startsWith("select")));
    assert.equal(started.length, 0);
    assert.ok(byTestId("move-to-runner-dialog"), "the dialog stays open");
  } finally {
    removeStart();
    await app.unmount();
  }
});

test("without a saved SSH host the dialog explains how a host becomes a runner", async () => {
  const app = mount({ entries: [] });
  await app.render();
  try {
    await act(async () => {
      requestMoveTaskToRunner({ taskId: "task1234-abcd", workspacePath: "/Users/me/app" });
    });
    await waitFor(() => Boolean(byTestId("move-to-runner-empty")), "the empty state");
    assert.match(byTestId("move-to-runner-empty")!.textContent ?? "", /Open a folder on an SSH host you own with Remote connection once/u);
    assert.equal(byTestId("move-to-runner-confirm"), null);
    assert.deepEqual(app.calls, []);
  } finally {
    await app.unmount();
  }
});
