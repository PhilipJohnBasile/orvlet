// specs/present-deliverables.md "Deliverables pane and the outputs folder" and "Gallery". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskOutputsDialog.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ITaskOutputService, TaskOutput, TaskOutputSearchResult } from "@orvlet/services";
import { ArtifactOpenerProvider } from "../src/artifacts/ArtifactOpenerContext.js";
import type { OpenArtifactRequest } from "../src/artifacts/artifactSidePaneTab.js";
import { TaskOutputsDialog } from "../src/deliverables/TaskOutputsDialog.js";
import { requestTaskOutputs, addTaskOutputsListener } from "../src/deliverables/taskOutputsRequests.js";
import { galleryFilterKinds, groupOutputsByKind, outputOpenTarget } from "../src/deliverables/taskOutputsView.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TestProviders } from "./providerTestHarness.js";

const OUTPUTS: TaskOutput[] = [
  { id: "path:report.html", kind: "artifact", title: "Report", path: "report.html", source: "present", toolCallId: "c1", createdAt: 3, action: "created" },
  { id: "url:https://example.com/pr", kind: "link", title: "Pull request", url: "https://example.com/pr", source: "present", toolCallId: "c1", createdAt: 3 },
  { id: "path:out/plan.docx", kind: "document", title: "plan.docx", path: "out/plan.docx", source: "document", toolCallId: "c2", createdAt: 2 },
];

function fakeService() {
  const calls: Array<[string, unknown]> = [];
  const service: ITaskOutputService = {
    async listTaskOutputs(params) {
      calls.push(["list", params]);
      return { taskId: params.taskId, title: "Build site", updatedAt: 1, outputs: OUTPUTS };
    },
    async searchOutputs(params) {
      calls.push(["search", params]);
      const results: TaskOutputSearchResult[] = [
        { ...OUTPUTS[0]!, taskId: "task-1", taskTitle: "Build site" },
        { id: "path:logo.png", kind: "image", title: "logo.png", path: "logo.png", source: "image", toolCallId: "c9", createdAt: 9, taskId: "task-2", taskTitle: "Draw logo" },
      ];
      return results;
    },
    async saveTaskOutputsToFolder(params) {
      calls.push(["save", params]);
      return { folder: `${params.destination}/Build-site-2026-09-29`, copied: ["report.html"], skipped: [] };
    },
  };
  return { service, calls };
}

async function withDom(run: (container: HTMLElement) => Promise<void>) {
  const container = testDom.window.document.getElementById("root")!;
  await run(container);
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 10)));

test("view helpers: filters, groups and open targets", () => {
  assert.equal(galleryFilterKinds("all"), undefined);
  assert.deepEqual(galleryFilterKinds("documents"), ["document", "report"]);
  assert.deepEqual(groupOutputsByKind(OUTPUTS).map((group) => group.label), ["Artifacts", "Documents", "Links"]);
  assert.deepEqual(outputOpenTarget(OUTPUTS[0]!, "/w"), { type: "artifact", path: "/w/report.html", title: "report.html", outsideWorkspace: false });
  assert.deepEqual(outputOpenTarget(OUTPUTS[2]!, "/w"), { type: "file", path: "/w/out/plan.docx", title: "plan.docx", outsideWorkspace: false });
  assert.deepEqual(outputOpenTarget(OUTPUTS[1]!, "/w"), { type: "link", url: "https://example.com/pr" });
  assert.equal(outputOpenTarget({ ...OUTPUTS[1]!, url: "javascript:alert(1)" }, "/w"), null);
});

test("requests reach the pane of that task only once", () => {
  const seen: string[] = [];
  const a = addTaskOutputsListener("task-1", (scope) => seen.push(`a:${scope}`));
  const b = addTaskOutputsListener("task-1", (scope) => seen.push(`b:${scope}`));
  assert.equal(requestTaskOutputs({ taskId: "task-1", scope: "all" }), true);
  assert.equal(requestTaskOutputs({ taskId: "task-2", scope: "task" }), false);
  assert.deepEqual(seen, ["a:all"]);
  a();
  b();
});

test("the dialog lists the task's outputs, opens them, saves to a chosen folder and searches the gallery", async () => {
  await withDom(async (container) => {
    const { service, calls } = fakeService();
    const opened: OpenArtifactRequest[] = [];
    const files: unknown[] = [];
    const urls: string[] = [];
    const selectDirectory = async () => "/Users/me/Outputs";
    const revealed: string[] = [];
    let scope: "task" | "all" = "task";
    const root = createRoot(container);
    const render = () =>
      root.render(
        <OrvletIntlProvider>
         <TestProviders>
          <ArtifactOpenerProvider available taskId="task-1" workspacePath="/work/site" onOpen={(request) => opened.push(request)}>
            <TaskOutputsDialog
              open
              scope={scope}
              onScopeChange={(next) => {
                scope = next;
                render();
              }}
              onOpenChange={() => {}}
              taskId="task-1"
              workspacePath="/work/site"
              isRemote={false}
              service={service}
              fileService={undefined}
              platform={{
                selectDirectory,
                openInFileManager: async (path: string) => {
                  revealed.push(path);
                  return { success: true };
                },
              }}
              onOpenCodeViewer={(source) => files.push(source)}
              onOpenBrowserUrl={(url) => urls.push(url)}
            />
          </ArtifactOpenerProvider>
         </TestProviders>
        </OrvletIntlProvider>,
      );
    await act(async () => render());
    await settle();
    const doc = container.ownerDocument;
    assert.deepEqual(calls[0], ["list", { workspaceKey: "/work/site", taskId: "task-1" }]);
    const rows = [...doc.querySelectorAll<HTMLButtonElement>("[data-testid=task-output-open]")];
    assert.equal(rows.length, 3);
    assert.match(doc.body.textContent ?? "", /Artifacts.*Report.*Documents.*plan\.docx.*Links.*Pull request/s);
    await act(async () => rows[0]!.click());
    assert.deepEqual(opened[0]?.target, { kind: "file", path: "/work/site/report.html", title: "report.html" });
    await act(async () => rows[1]!.click());
    assert.deepEqual(files, [{ type: "file", title: "plan.docx", path: "/work/site/out/plan.docx" }]);
    await act(async () => rows[2]!.click());
    assert.deepEqual(urls, ["https://example.com/pr"]);

    const save = doc.querySelector<HTMLButtonElement>("[data-testid=task-outputs-save-folder]")!;
    await act(async () => save.click());
    await settle();
    assert.deepEqual(calls.find(([name]) => name === "save")?.[1], {
      workspaceKey: "/work/site",
      taskId: "task-1",
      workspacePath: "/work/site",
      destination: "/Users/me/Outputs",
    });

    await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=task-outputs-all-tasks]")!.click());
    await settle();
    assert.deepEqual(calls.at(-1), ["search", { workspaceKey: "/work/site", limit: 200 }]);
    assert.match(doc.body.textContent ?? "", /Draw logo/);
    assert.equal(doc.querySelector("[data-testid=task-outputs-save-folder]"), null, "save is per task");
    const imagesFilter = [...doc.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Images")!;
    await act(async () => imagesFilter.click());
    await settle();
    assert.deepEqual(calls.at(-1), ["search", { workspaceKey: "/work/site", kinds: ["image"], limit: 200 }]);
    await act(async () => root.unmount());
  });
});

test("remote projects do not offer Save to folder", async () => {
  await withDom(async (container) => {
    const { service } = fakeService();
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
         <TestProviders>
          <TaskOutputsDialog
            open
            scope="task"
            onScopeChange={() => {}}
            onOpenChange={() => {}}
            taskId="task-1"
            workspacePath="/home/me/site"
            workspaceIdentity="remote:ssh:host:/home/me/site"
            isRemote
            service={service}
            fileService={undefined}
            platform={{ selectDirectory: async () => null, openInFileManager: async () => ({ success: true }) }}
          />
         </TestProviders>
        </OrvletIntlProvider>,
      ),
    );
    await settle();
    assert.equal(container.ownerDocument.querySelector("[data-testid=task-outputs-save-folder]"), null);
    assert.equal(container.ownerDocument.querySelectorAll("[data-testid=task-output-open]").length, 3);
    await act(async () => root.unmount());
  });
});

// Review finding F6: outputs outside the project are marked, get no thumbnail and ask before opening.
test("an output outside the project asks before opening and is not thumbnailed", async () => {
  const { useConfirmDialogStore } = await import("../src/store/confirmDialogStore.js");
  const outside: TaskOutput = { id: "path:/Users/me/secret.png", kind: "image", title: "secret.png", path: "/Users/me/secret.png", source: "image", toolCallId: "c", createdAt: 1 };
  const reads: string[] = [];
  const files: unknown[] = [];
  const service: ITaskOutputService = {
    listTaskOutputs: async () => ({ taskId: "task-1", title: "t", updatedAt: 1, outputs: [outside] }),
    searchOutputs: async () => [{ ...outside, taskId: "task-1", taskTitle: "t" }],
    saveTaskOutputsToFolder: async () => ({ folder: "", copied: [], skipped: [] }),
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
       <TestProviders>
        <TaskOutputsDialog
          open
          scope="all"
          onScopeChange={() => {}}
          onOpenChange={() => {}}
          taskId="task-1"
          workspacePath="/work/site"
          isRemote={false}
          service={service}
          fileService={{ readMediaPreview: async ({ path }: { path: string }) => { reads.push(path); return { path, mediaType: "image/png", dataBase64: "", totalBytes: 0 }; } } as never}
          platform={null}
          onOpenCodeViewer={(source) => files.push(source)}
        />
       </TestProviders>
      </OrvletIntlProvider>,
    ),
  );
  await settle();
  const doc = container.ownerDocument;
  assert.ok(doc.querySelector("[data-testid=task-output-outside]"));
  assert.deepEqual(reads, [], "no thumbnail is read from outside the project");
  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=task-output-open]")!.click());
  assert.equal(useConfirmDialogStore.getState().pendingRequest?.title, "Open a file outside this project?");
  assert.deepEqual(files, []);
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
  await settle();
  assert.equal(files.length, 1);
  await act(async () => root.unmount());
});
