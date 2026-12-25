import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IOrvletTaskService } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { DropdownMenu, DropdownMenuContent } from "../src/components/ui/dropdown-menu.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { MultiRepositoryMigrationDialog } from "../src/project-authoring/MultiRepositoryMigrationDialog.js";
import { ProjectAuthoringMenuItems } from "../src/project-authoring/ProjectAuthoringMenuItems.js";
import { addProjectAuthoringListener, type ProjectAuthoringRequest, type ProjectAuthoringTarget } from "../src/project-authoring/projectAuthoringRequests.js";

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 10)));

test("local project menu item dispatches the migration request with its workspace identity", async () => {
  const received: ProjectAuthoringRequest[] = [];
  const removeListener = addProjectAuthoringListener((request) => received.push(request));
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <OrvletIntlProvider>
      <DropdownMenu open>
        <DropdownMenuContent>
          <ProjectAuthoringMenuItems workspacePath="/workspace/current" workspaceIdentity="local:/workspace/current" />
        </DropdownMenuContent>
      </DropdownMenu>
    </OrvletIntlProvider>,
  ));
  await settle();
  const item = container.ownerDocument.querySelector<HTMLDivElement>("[data-testid='project-menu-multi-repository-migration']");
  assert.ok(item, "local projects expose the migration entry");
  await act(async () => item.click());
  await settle();
  assert.deepEqual(received, [{ kind: "multi-repository-migration", target: { workspacePath: "/workspace/current", workspaceIdentity: "local:/workspace/current" } }]);
  await act(async () => root.unmount());
  removeListener();
  container.remove();
});

test("dialog reviews local repositories in dependency order and submits only on explicit start", async () => {
  const calls: unknown[] = [];
  const service = {
    async listMultiRepositoryMigrationPipelines() { return []; },
    async startMultiRepositoryMigrationPipeline(request: unknown) { calls.push(request); return {}; },
    async stopMultiRepositoryMigrationPipeline() { return null; },
    async resumeMultiRepositoryMigrationPipeline() { return null; },
  } as unknown as Pick<IOrvletTaskService,
    "startMultiRepositoryMigrationPipeline" | "listMultiRepositoryMigrationPipelines" | "stopMultiRepositoryMigrationPipeline" | "resumeMultiRepositoryMigrationPipeline">;
  const platform = { selectDirectory: async () => "/workspace/dependency" } as Pick<IPlatformService, "selectDirectory">;
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <OrvletIntlProvider>
      <MultiRepositoryMigrationDialog
        target={{ workspacePath: "/workspace/current" }}
        onClose={() => {}}
        onOpenTask={() => {}}
        service={service}
        platform={platform}
      />
    </OrvletIntlProvider>,
  ));
  await settle();
  const document = container.ownerDocument;
  const goal = document.querySelector<HTMLTextAreaElement>("[aria-label='Migration goal']")!;
  const setValue = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(goal, "Move the shared API and update its consumer.");
    goal.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
  const addRepository = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Add repository"))!;
  await act(async () => addRepository.click());
  await settle();

  assert.match(document.body.textContent ?? "", /current.*dependency/s);
  assert.match(document.body.textContent ?? "", /Execution order.*current.*dependency/s);
  assert.equal(calls.length, 0, "selecting repositories does not create tasks");

  const start = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Start pipeline"))!;
  await act(async () => start.click());
  await settle();
  assert.equal(calls.length, 1);
  const request = calls[0] as { ownerWorkspacePath: string; goal: string; repositories: Array<{ id: string; label?: string; workspacePath: string; dependsOn: string[] }> };
  assert.equal(request.ownerWorkspacePath, "/workspace/current");
  assert.equal(request.goal, "Move the shared API and update its consumer.");
  assert.deepEqual(request.repositories.map(({ id, label, workspacePath, dependsOn }) => ({ id, label, workspacePath, dependsOn })), [
    { id: "current-project", label: "current", workspacePath: "/workspace/current", dependsOn: [] },
    { id: request.repositories[1]!.id, label: "dependency", workspacePath: "/workspace/dependency", dependsOn: ["current-project"] },
  ]);
  assert.match(request.repositories[1]!.id, /^[0-9a-f-]{36}$/u);
  await act(async () => root.unmount());
  container.remove();
});

test("dialog resets its draft on workspace/session changes and ignores an old folder selection", async () => {
  const calls: Array<{ ownerWorkspacePath: string; ownerWorkspaceIdentity?: string; goal: string; repositories: Array<{ workspacePath: string }> }> = [];
  const service = {
    async listMultiRepositoryMigrationPipelines() { return []; },
    async startMultiRepositoryMigrationPipeline(request: unknown) { calls.push(request as typeof calls[number]); return {}; },
    async stopMultiRepositoryMigrationPipeline() { return null; },
    async resumeMultiRepositoryMigrationPipeline() { return null; },
  } as unknown as Pick<IOrvletTaskService,
    "startMultiRepositoryMigrationPipeline" | "listMultiRepositoryMigrationPipelines" | "stopMultiRepositoryMigrationPipeline" | "resumeMultiRepositoryMigrationPipeline">;
  let selectionCount = 0;
  let resolveStaleSelection: ((path: string | null) => void) | undefined;
  const platform = {
    selectDirectory() {
      selectionCount += 1;
      if (selectionCount === 2) return new Promise<string | null>((resolve) => { resolveStaleSelection = resolve; });
      return Promise.resolve(selectionCount === 1 ? "/workspace/old-dependency" : "/workspace/new-dependency");
    },
  } as Pick<IPlatformService, "selectDirectory">;
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const initialTarget = { workspacePath: "/workspace/current", workspaceIdentity: "local:/workspace/current" };
  const renderDialog = (target: ProjectAuthoringTarget, remoteSessionId?: string) => (
    <OrvletIntlProvider>
      <MultiRepositoryMigrationDialog
        target={target}
        {...(remoteSessionId ? { remoteSessionId } : {})}
        onClose={() => {}}
        onOpenTask={() => {}}
        service={service}
        platform={platform}
      />
    </OrvletIntlProvider>
  );
  await act(async () => root.render(renderDialog(initialTarget)));
  await settle();
  const document = container.ownerDocument;
  const setGoal = async (value: string) => {
    const goal = document.querySelector<HTMLTextAreaElement>("[aria-label='Migration goal']")!;
    const setValue = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(goal, value);
      goal.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
  };
  const addRepository = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Add repository"))!;
  const selectedRepositories = () => document.querySelector<HTMLElement>("[aria-label='Selected repositories']")?.textContent ?? "";

  await setGoal("Old workspace goal");
  await act(async () => addRepository().click());
  await settle();
  assert.match(selectedRepositories(), /old-dependency/u);
  await act(async () => addRepository().click());

  // The exact workspace identity is unchanged; changing the captured remote session must still
  // create a new authoring draft and invalidate the pending picker from the previous session.
  await act(async () => root.render(renderDialog(initialTarget, "session-b")));
  await settle();
  assert.equal((document.querySelector<HTMLTextAreaElement>("[aria-label='Migration goal']")!).value, "");
  assert.doesNotMatch(selectedRepositories(), /old-dependency/u);
  assert.equal([...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Start pipeline"))?.disabled, true);

  await act(async () => resolveStaleSelection?.("/workspace/stale-dependency"));
  await settle();
  assert.doesNotMatch(selectedRepositories(), /stale-dependency/u);
  assert.equal(calls.length, 0);

  const nextTarget = { workspacePath: "/workspace/new", workspaceIdentity: "local:/workspace/new" };
  await act(async () => root.render(renderDialog(nextTarget)));
  await settle();
  assert.doesNotMatch(selectedRepositories(), /old-dependency|stale-dependency/u);
  await setGoal("New workspace goal");
  await act(async () => addRepository().click());
  await settle();
  const start = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Start pipeline"))!;
  await act(async () => start.click());
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.ownerWorkspacePath, "/workspace/new");
  assert.equal(calls[0]!.ownerWorkspaceIdentity, "local:/workspace/new");
  assert.equal(calls[0]!.goal, "New workspace goal");
  assert.deepEqual(calls[0]!.repositories.map((repository) => repository.workspacePath), ["/workspace/new", "/workspace/new-dependency"]);

  await act(async () => root.unmount());
  container.remove();
});
