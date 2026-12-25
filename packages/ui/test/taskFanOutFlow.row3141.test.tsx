// Synthetic DOM → production picker/dialog → Host service → real temporary Git worktrees.
// Ordinary task admission is a recording port: no model, Electron, browser or user data is used.
import { testDom } from "./domGlobals.js";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IServiceAccessor, ModelSelectionView } from "@orvlet/services";
import { createTaskFanOutService } from "../../services/src/task-fan-out/taskFanOutService.js";
import { createTaskFanOutStore } from "../../services/src/task-fan-out/taskFanOutStore.js";
import { createGitWorktreeService } from "../../services/src/git/worktreeService.js";

registerHooks({ load(url, context, nextLoad) {
  if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
    return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
  }
  return nextLoad(url, context);
} });
const doc = testDom.window.document;
const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd })).stdout.trim();
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 25)); }); };
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await settle();
  assert.ok(check(), "expected DOM/Host transition completed");
}

test("Shift selection and confirmation create distinct Git worktrees; partial retry keeps frozen content", async () => {
  const { ModelConfigSelect } = await import("../src/ModelConfigSelect.js");
  const { TaskFanOutDialog } = await import("../src/v4/fan-out/TaskFanOutDialog.js");
  const { buildFanOutModelEntries } = await import("../src/v4/fan-out/multiModelSelection.js");
  const { useMultiModelSelectionStore: selection } = await import("../src/store/multiModelSelectionStore.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { useRemoteWorkspaceSessionStore: remotes } = await import("../src/store/remoteWorkspaceSessionStore.js");
  const { encodeCustomModelValue: encode } = await import("../src/lib/orvletCustomModelValue.js");
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3141-ui-")));
  const repo = join(base, "repo");
  const admitted: any[] = [];
  const created: any[] = [];
  let loseAck = true;
  let completed = false;
  const root = createRoot(doc.getElementById("root")!);
  try {
    await mkdir(repo);
    await writeFile(join(base, "attachment.txt"), "frozen attachment bytes");
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "base.txt"), "chosen base");
    await git(repo, "add", "."); await git(repo, "commit", "-qm", "fixture");
    await git(repo, "branch", "chosen");
    const host = createTaskFanOutService({
      store: createTaskFanOutStore(() => join(base, "batches")),
      git: { repoRoot: async () => repo },
      worktrees: createGitWorktreeService({ managedRoot: () => join(base, "worktrees") }),
      tasks: {
        createTask: async (params) => {
          if (params.reconcileCreationOnly) {
            const at = created.findIndex((item) => item.creationOperationId === params.creationOperationId);
            assert.ok(at >= 0);
            return { taskId: `task-${at + 1}`, workspacePath: params.workspacePath } as never;
          }
          created.push(params);
          return { taskId: `task-${created.length}`, workspacePath: params.workspacePath } as never;
        },
        sendPrompt: async (params) => {
          assert.equal(await readFile(params.attachments![0]!.localPath!, "utf8"), "frozen attachment bytes");
          admitted.push(params);
          if (loseAck && params.taskId === "task-2") throw new Error("synthetic acknowledgement loss");
        },
      },
    });
    const services = {
      taskFanOutService: host,
      settingService: { get: async () => ({ gitWorkflow: {} }) },
      gitService: {
        getLocalBranches: async () => ({ branches: [{ name: "chosen" }] }),
        refresh: async () => ({ summary: { isRepository: true, branchName: "chosen" } }),
      },
    } as unknown as IServiceAccessor;
    remotes.getState().registerBaseServices(services);
    const values = [encode("fixture", "alpha"), encode("fixture", "beta")];
    const view = { providers: [{ providerId: "fixture", config: {}, models: ["alpha", "beta"].map((modelId) => ({
      modelId, config: { optionSpecs: { reasoningLevel: { values: ["default"] } } },
    })) }] } as unknown as ModelSelectionView;
    function Harness() {
      const selected = selection((s) => s.byWorkspaceKey[repo]);
      const [snapshot, setSnapshot] = useState<any>(null);
      const [open, setOpen] = useState(false);
      return <>
        <ModelConfigSelect open={!snapshot} modelGroups={[{ key: "fixture", label: "Fixture", directItems: true,
          items: values.map((value, i) => ({ key: value, value, name: ["Alpha", "Beta"][i]! })) }]}
          normalizedValue={values[0]!} triggerLabel="Alpha" showManageModelsAction={false}
          lockReasonMessage="" isItemLocked={() => false} onValueChange={() => {}}
          multiSelectValues={selected ?? []} onMultiSelectToggle={(clickedValue) => selection.getState().gesture({
            workspacePath: repo, currentModelValue: values[0]!, clickedValue, shift: true,
          })} focusSelectorOnClose={null} />
        <button data-testid="fixture-send" onClick={() => {
          if (!snapshot) setSnapshot({ batchId: "ui-batch-3141", workspacePath: repo, prompt: "Frozen prompt", mode: "plan",
            attachments: [{ ref: join(base, "attachment.txt"), fileName: "attachment.txt", mime: "text/plain", bytes: 23 }], entries: buildFanOutModelEntries(view, selected ?? []).entries, unavailable: [], createdAt: 1 });
          setOpen(true);
        }}>Send</button>
        <input data-testid="fixture-draft" defaultValue="Frozen prompt" />
        <TaskFanOutDialog open={open} snapshot={snapshot} onOpenChange={setOpen} onStarted={() => { completed = true; }} />
      </>;
    }
    await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={{} as never}><ServiceProvider services={services}><TabStoreProvider><Harness /></TabStoreProvider></ServiceProvider></PlatformProvider></OrvletIntlProvider>));
    await settle();
    const option = [...doc.querySelectorAll<HTMLElement>('[data-testid^="chat-model-select-item"]')].find((node) => node.dataset.testid?.endsWith(values[1]!))!;
    assert.ok(option);
    await act(async () => {
      option.dispatchEvent(new testDom.window.PointerEvent("pointerdown", { bubbles: true, shiftKey: true }));
      option.click();
    });
    assert.equal(selection.getState().selectionFor(repo).length, 2);
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="fixture-send"]')!.click());
    await until(() => !!doc.querySelector('[data-testid="task-fan-out-base-branch"]'));
    // Use the actual input event to select a starting branch.
    await act(async () => {
      const field = doc.querySelector<HTMLInputElement>('[data-testid="task-fan-out-base-branch"]')!;
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(field, "chosen");
      field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
      doc.querySelector<HTMLButtonElement>('[data-testid="task-fan-out-start"]')!.click();
    });
    await until(() => !!doc.querySelector('[data-testid="task-fan-out-partial"]'));
    assert.equal(created.length, 2);
    assert.ok(created.every((task) => task.mode === "plan"));
    assert.equal(new Set(created.map((task) => task.workspacePath)).size, 2);
    for (const task of created) {
      assert.equal(await readFile(join(task.workspacePath, "base.txt"), "utf8"), "chosen base");
      assert.equal(await git(task.workspacePath, "rev-parse", "HEAD"), await git(repo, "rev-parse", "chosen"));
    }
    assert.equal(doc.querySelector<HTMLInputElement>('[data-testid="fixture-draft"]')!.value, "Frozen prompt");
    // Dismiss and reopen the same batch, then retry only the unacknowledged prompt.
    await act(async () => [...doc.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Cancel")!.click());
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="fixture-send"]')!.click());
    loseAck = false;
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="task-fan-out-start"]')!.click());
    await until(() => completed);
    assert.equal(created.length, 2);
    assert.equal(admitted.length, 3);
    assert.equal(admitted[1].messageId, admitted[2].messageId);
    assert.ok(admitted.every((p) => p.content === "Frozen prompt"));
    assert.ok(doc.querySelector('[data-testid="fixture-send"]'), "composer remains mounted");
  } finally {
    await act(async () => root.unmount());
    selection.getState().clear(repo);
    remotes.setState({ baseServices: null });
    await rm(base, { recursive: true, force: true });
  }
});

test("a remote confirmation uses its frozen identity/session; disconnect cannot fall back to the local Host", async () => {
  const { TaskFanOutDialog } = await import("../src/v4/fan-out/TaskFanOutDialog.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { useRemoteWorkspaceSessionStore: remotes } = await import("../src/store/remoteWorkspaceSessionStore.js");
  let localCalls = 0;
  const remoteCalls: any[] = [];
  const local = { settingService: { get: async () => ({}) }, taskFanOutService: { startFanOut: async () => { localCalls++; throw new Error("wrong Host"); } } } as unknown as IServiceAccessor;
  const remote = {
    gitService: { getLocalBranches: async () => ({ branches: [] }), refresh: async () => ({ summary: { isRepository: false } }) },
    taskFanOutService: { startFanOut: async (request: any) => {
      remoteCalls.push(request);
      return { ...request, status: "started", entries: request.entries.map((e: any) => ({ ...e, status: "created", taskId: e.entryId })) };
    } },
  } as unknown as IServiceAccessor;
  const snapshot = { batchId: "remote-batch-3141", workspacePath: "/same/path", workspaceIdentity: "remote:ssh:host-a:/same/path",
    remoteSessionId: "session-host-a", prompt: "remote frozen", mode: "build" as const, attachments: [], unavailable: [], createdAt: 1,
    entries: ["a", "b"].map((id) => ({ entryId: id, modelSelection: { providerId: "fixture", modelId: id } })) };
  const root = createRoot(doc.getElementById("root")!);
  const render = async (value: typeof snapshot) => {
    await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={{} as never}><ServiceProvider services={local}><TabStoreProvider>
      <TaskFanOutDialog open snapshot={value} onOpenChange={() => {}} onStarted={() => {}} />
    </TabStoreProvider></ServiceProvider></PlatformProvider></OrvletIntlProvider>));
    await settle();
  };
  try {
    remotes.setState({ baseServices: local, sessionsById: { "session-host-a": { sessionId: "session-host-a", services: remote } },
      sessionIdByWorkspaceIdentity: { [snapshot.workspaceIdentity]: "session-host-a" }, sessionIdByWorkspacePath: {} });
    await render(snapshot);
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="task-fan-out-start"]')!.click());
    await until(() => remoteCalls.length === 1);
    assert.equal(remoteCalls[0].workspaceIdentity, snapshot.workspaceIdentity);
    assert.equal(remoteCalls[0].workspacePath, "/same/path");
    assert.equal(localCalls, 0);
    await act(async () => remotes.setState({ sessionsById: {}, sessionIdByWorkspaceIdentity: {} }));
    await render({ ...snapshot, batchId: "remote-batch-disconnected" });
    assert.equal(doc.querySelector<HTMLButtonElement>('[data-testid="task-fan-out-start"]')!.disabled, true);
    assert.equal(localCalls, 0);
    assert.equal(remoteCalls.length, 1);
  } finally {
    await act(async () => root.unmount());
    remotes.setState({ baseServices: null, sessionsById: {}, sessionIdByWorkspaceIdentity: {}, sessionIdByWorkspacePath: {} });
  }
});

test("partial remote batch keeps exact request and selected base across reconnect", async () => {
  const { TaskFanOutDialog } = await import("../src/v4/fan-out/TaskFanOutDialog.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { useRemoteWorkspaceSessionStore: remotes } = await import("../src/store/remoteWorkspaceSessionStore.js");
  const calls: string[] = [];
  const local = { settingService: { get: async () => ({ gitWorkflow: { newWorktreeBase: "head" } }) } } as unknown as IServiceAccessor;
  const snapshot = { batchId: "reconnect-frozen", workspacePath: "/same/path", workspaceIdentity: "remote:ssh:fixture:/same/path", remoteSessionId: "session-fixture",
    prompt: "unchanged prompt", mode: "build" as const, attachments: [], unavailable: [], createdAt: 1,
    entries: ["a", "b"].map((id) => ({ entryId: id, modelSelection: { providerId: "fixture", modelId: id } })) };
  const remote = (branch: string) => ({ gitService: {
    getLocalBranches: async () => ({ branches: [{ name: branch }] }),
    refresh: async () => ({ summary: { isRepository: true, branchName: branch } }),
  }, taskFanOutService: { startFanOut: async (request: any) => {
    calls.push(JSON.stringify(request));
    return { ...request, status: "partial", entries: request.entries.map((e: any, i: number) => ({ ...e, status: i ? "failed" : "created", taskId: i ? undefined : "accepted-task", error: i ? "retry" : undefined })) };
  } } } as unknown as IServiceAccessor);
  const connect = (services: IServiceAccessor) => remotes.setState({ baseServices: local,
    sessionsById: { "session-fixture": { sessionId: "session-fixture", services } }, sessionIdByWorkspaceIdentity: { [snapshot.workspaceIdentity]: "session-fixture" }, sessionIdByWorkspacePath: {} });
  const root = createRoot(doc.getElementById("root")!);
  try {
    connect(remote("chosen"));
    await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={{} as never}><ServiceProvider services={local}><TabStoreProvider>
      <TaskFanOutDialog open snapshot={snapshot} onOpenChange={() => {}} onStarted={() => {}} />
    </TabStoreProvider></ServiceProvider></PlatformProvider></OrvletIntlProvider>));
    await until(() => !doc.querySelector<HTMLButtonElement>('[data-testid="task-fan-out-start"]')!.disabled);
    await act(async () => {
      const field = doc.querySelector<HTMLInputElement>('[data-testid="task-fan-out-base-branch"]')!;
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(field, "chosen");
      field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="task-fan-out-start"]')!.click());
    await until(() => !!doc.querySelector('[data-testid="task-fan-out-partial"]'));
    await act(async () => remotes.setState({ sessionsById: {}, sessionIdByWorkspaceIdentity: {} }));
    assert.equal(doc.querySelector<HTMLButtonElement>('[data-testid="task-fan-out-start"]')!.disabled, true);
    await act(async () => connect(remote("other")));
    await until(() => !doc.querySelector<HTMLButtonElement>('[data-testid="task-fan-out-start"]')!.disabled);
    const field = doc.querySelector<HTMLInputElement>('[data-testid="task-fan-out-base-branch"]')!;
    assert.equal(field.value, "chosen"); assert.equal(field.disabled, true);
    assert.match(doc.querySelector('[data-testid="task-fan-out-start"]')!.textContent!, /Retry 1 failed/);
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="task-fan-out-start"]')!.click());
    await until(() => calls.length === 2);
    assert.equal(calls[1], calls[0]);
  } finally {
    await act(async () => root.unmount());
    remotes.setState({ baseServices: null, sessionsById: {}, sessionIdByWorkspaceIdentity: {}, sessionIdByWorkspacePath: {} });
  }
});
