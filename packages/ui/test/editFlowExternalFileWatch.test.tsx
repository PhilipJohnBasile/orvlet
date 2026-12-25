import assert from "node:assert/strict";
import test from "node:test";
import type { IEditorCompletionService, IFileService, IFileWatcherService } from "@orvlet/services";
import type { FileWatchEvent } from "@orvlet/shared";
import { useFileEditorDraftStore } from "../src/lib/fileEditor.js";
import { createEditFlowExternalFileTracker } from "../src/file-editor/useEditFlowExternalFileWatch.js";
import { useEditFlowStore } from "../src/file-editor/editFlowStore.js";

let caseNumber = 0;

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

function version(content: string) {
  return { sha256: `hash:${content}`, size: Buffer.byteLength(content), mtimeMs: 1 };
}

function makeHarness(
  options: {
    rejectPath?: boolean;
    deferredCheck?: boolean;
    deferredCheckOnCall?: number;
    readFailure?: boolean;
    watchFailure?: boolean;
    enabled?: boolean;
    fileName?: string;
  } = {},
) {
  const workspacePath = `/edit-flow-external-${++caseNumber}`;
  const path = `${workspacePath}/src/${options.fileName ?? "file.ts"}`;
  const workspaceKey = workspacePath;
  const draftKey = `${workspaceKey}\0${path}`;
  useEditFlowStore.getState().clear(workspaceKey);
  useFileEditorDraftStore.getState().load(draftKey, "base\n", version("base\n"), true);

  let textOnDisk = "base\n";
  let readCalls = 0;
  let checkCalls = 0;
  const operations: string[] = [];
  let listener: ((event: FileWatchEvent) => void) | null = null;
  let unwatchCalls = 0;
  let resolveCheck:
    | ((result: Awaited<ReturnType<IEditorCompletionService["checkEditFlowPaths"]>>) => void)
    | null = null;

  const fileService = {
    async readWorkspaceTextFile(request: { workspaceRoot: string; path: string }) {
      readCalls += 1;
      operations.push("read");
      if (options.readFailure) throw new Error("read failed");
      return {
        status: "ok" as const,
        path: request.path,
        content: textOnDisk,
        version: version(textOnDisk),
      };
    },
  } satisfies Pick<IFileService, "readWorkspaceTextFile">;

  const completionService = {
    checkEditFlowPaths(request) {
      checkCalls += 1;
      operations.push("path-check");
      if (options.deferredCheck && options.deferredCheckOnCall === checkCalls) {
        return new Promise<Awaited<ReturnType<IEditorCompletionService["checkEditFlowPaths"]>>>(
          (resolve) => {
            resolveCheck = resolve;
          },
        );
      }
      if (options.rejectPath) {
        return Promise.resolve({
          accepted: [],
          refused: request.paths.map((requestedPath) => ({
            path: requestedPath,
            reason: "The file is outside the project.",
          })),
        });
      }
      return Promise.resolve({
        accepted: request.paths.map((requestedPath) => ({
          path: requestedPath,
          relativePath: "src/file.ts",
        })),
        refused: [],
      });
    },
  } satisfies Pick<IEditorCompletionService, "checkEditFlowPaths">;

  const fileWatcherService = {
    async watch() {
      operations.push("watch");
      if (options.watchFailure) throw new Error("watch failed");
      return { id: "watch-1" };
    },
    async unwatch() {
      unwatchCalls += 1;
    },
    onDynamicChange() {
      return (nextListener: (event: FileWatchEvent) => void) => {
        listener = nextListener;
        return {
          dispose: () => {
            listener = null;
          },
        };
      };
    },
  } satisfies Pick<IFileWatcherService, "watch" | "unwatch" | "onDynamicChange">;

  const tracker = createEditFlowExternalFileTracker({
    enabled: options.enabled ?? true,
    workspaceKey,
    workspacePath,
    path,
    draftKey,
    fileService,
    completionService: options.enabled === false ? null : completionService,
    fileWatcherService,
  });

  return {
    tracker,
    workspaceKey,
    path,
    draftKey,
    get readCalls() {
      return readCalls;
    },
    get checkCalls() {
      return checkCalls;
    },
    get unwatchCalls() {
      return unwatchCalls;
    },
    get operations() {
      return [...operations];
    },
    get listenerReady() {
      return listener !== null;
    },
    setDiskText(content: string) {
      textOnDisk = content;
    },
    emit(event: FileWatchEvent) {
      listener?.(event);
    },
    get resolveCheck() {
      return resolveCheck;
    },
    cleanup() {
      useEditFlowStore.getState().clear(workspaceKey);
      useFileEditorDraftStore.getState().discard(draftKey);
    },
  };
}

test("an external write to the open file is tracked after the Host accepts it", async () => {
  const harness = makeHarness();
  const stop = harness.tracker.start();
  try {
    await flush();
    assert.equal(harness.listenerReady, true);
    assert.deepEqual(harness.operations.slice(0, 4), ["path-check", "watch", "path-check", "read"]);
    const initialReads = harness.readCalls;
    const initialChecks = harness.checkCalls;

    harness.setDiskText("changed\r\n");
    harness.emit({ dirPath: "/project/src", changedPath: harness.path });
    await flush();

    assert.equal(harness.readCalls, initialReads + 1);
    assert.equal(harness.checkCalls, initialChecks + 2);
    assert.deepEqual(harness.operations.slice(4), ["path-check", "read", "path-check"]);
    assert.deepEqual(
      useEditFlowStore
        .getState()
        .workspaces[harness.workspaceKey]?.files.map(({ relativePath, base, latest }) => [
          relativePath,
          base,
          latest,
        ]),
      [["src/file.ts", "base\n", "changed\n"]],
    );

    harness.emit({ dirPath: "/project/src", changedPath: harness.path });
    await flush();
    assert.equal(useEditFlowStore.getState().workspaces[harness.workspaceKey]?.revision, 1);
    assert.equal(harness.checkCalls, initialChecks + 3);
  } finally {
    stop();
    harness.cleanup();
  }
});

test("an external reversion to the saved base removes that file from the tracked set", async () => {
  const harness = makeHarness();
  const stop = harness.tracker.start();
  try {
    await flush();
    const initialChecks = harness.checkCalls;
    harness.setDiskText("changed\n");
    harness.emit({ dirPath: "/project/src", changedPath: harness.path });
    await flush();
    harness.setDiskText("base\n");
    harness.emit({ dirPath: "/project/src", changedPath: harness.path });
    await flush();

    assert.deepEqual(useEditFlowStore.getState().workspaces[harness.workspaceKey]?.files, []);
    assert.equal(useEditFlowStore.getState().workspaces[harness.workspaceKey]?.revision, 2);
    assert.equal(harness.checkCalls, initialChecks + 4);
  } finally {
    stop();
    harness.cleanup();
  }
});

test("the watch ignores another path and does not duplicate the editor's own save", async () => {
  const harness = makeHarness();
  const stop = harness.tracker.start();
  try {
    await flush();
    const initialReads = harness.readCalls;
    const initialChecks = harness.checkCalls;
    harness.emit({ dirPath: "/project/src", changedPath: "/project/src/other.ts" });
    await flush();
    assert.equal(harness.readCalls, initialReads);

    useFileEditorDraftStore
      .getState()
      .markSaved(harness.draftKey, "own save\n", version("own save\n"));
    harness.setDiskText("own save\n");
    harness.emit({ dirPath: "/project/src", changedPath: harness.path });
    await flush();
    assert.equal(harness.checkCalls, initialChecks + 1);
    assert.equal(useEditFlowStore.getState().workspaces[harness.workspaceKey], undefined);
  } finally {
    stop();
    harness.cleanup();
  }
});

test("dirty drafts are left alone on disk notifications; a confirmed reload can still be recorded", async () => {
  const harness = makeHarness();
  const stop = harness.tracker.start();
  try {
    await flush();
    const initialChecks = harness.checkCalls;
    useFileEditorDraftStore.getState().setText(harness.draftKey, "unsaved draft\n");
    harness.setDiskText("agent write\n");
    harness.emit({ dirPath: "/project/src" });
    await flush();
    assert.equal(
      useFileEditorDraftStore.getState().drafts[harness.draftKey]?.text,
      "unsaved draft\n",
    );
    assert.equal(harness.checkCalls, initialChecks + 1);

    assert.equal(
      await harness.tracker.recordLoadedText("agent write\n", { allowDirtyDraft: true }),
      true,
    );
    assert.equal(
      useEditFlowStore.getState().workspaces[harness.workspaceKey]?.files[0]?.latest,
      "agent write\n",
    );
  } finally {
    stop();
    harness.cleanup();
  }
});

test("a refused Host path check leaves the edit-flow store unchanged", async () => {
  const harness = makeHarness({ rejectPath: true });
  const stop = harness.tracker.start();
  try {
    await flush();
    assert.equal(harness.checkCalls, 1);
    assert.equal(harness.listenerReady, false);
    assert.equal(harness.readCalls, 0);
    assert.equal(useEditFlowStore.getState().workspaces[harness.workspaceKey], undefined);
  } finally {
    stop();
    harness.cleanup();
  }
});

test("a secret-named file is refused before starting a watcher or reading it", async () => {
  const harness = makeHarness({ fileName: ".env" });
  const stop = harness.tracker.start();
  try {
    await flush();
    assert.equal(harness.checkCalls, 0);
    assert.equal(harness.listenerReady, false);
    assert.equal(harness.readCalls, 0);
    assert.equal(useEditFlowStore.getState().workspaces[harness.workspaceKey], undefined);
  } finally {
    stop();
    harness.cleanup();
  }
});

test("unmounting while the Host path check is pending drops the stale observation", async () => {
  const harness = makeHarness({ deferredCheck: true, deferredCheckOnCall: 4 });
  const stop = harness.tracker.start();
  try {
    await flush();
    assert.equal(harness.checkCalls, 2);
    harness.setDiskText("external\n");
    harness.emit({ dirPath: "/project/src", changedPath: harness.path });
    await flush();
    assert.equal(harness.checkCalls, 4);
    assert.ok(harness.resolveCheck);
    stop();
    harness.resolveCheck({
      accepted: [{ path: harness.path, relativePath: "src/file.ts" }],
      refused: [],
    });
    await flush();
    assert.equal(useEditFlowStore.getState().workspaces[harness.workspaceKey], undefined);
    assert.equal(harness.unwatchCalls, 1);
  } finally {
    stop();
    harness.cleanup();
  }
});

test("watch and read failures do not change the draft or tracking state", async () => {
  const watchFailure = makeHarness({ watchFailure: true });
  const stopWatch = watchFailure.tracker.start();
  try {
    await flush();
    assert.equal(watchFailure.listenerReady, false);
    assert.equal(watchFailure.readCalls, 0);
    assert.equal(useEditFlowStore.getState().workspaces[watchFailure.workspaceKey], undefined);
  } finally {
    stopWatch();
    watchFailure.cleanup();
  }

  const readFailure = makeHarness({ readFailure: true });
  const stopRead = readFailure.tracker.start();
  try {
    await flush();
    assert.equal(readFailure.listenerReady, true);
    readFailure.emit({ dirPath: "/project/src", changedPath: readFailure.path });
    await flush();
    assert.equal(readFailure.checkCalls, 3);
    assert.equal(
      useFileEditorDraftStore.getState().drafts[readFailure.draftKey]?.baseText,
      "base\n",
    );
    assert.equal(useEditFlowStore.getState().workspaces[readFailure.workspaceKey], undefined);
  } finally {
    stopRead();
    readFailure.cleanup();
  }
});

test("remote or otherwise disabled workspaces do not install a watcher or record text", async () => {
  const harness = makeHarness({ enabled: false });
  const stop = harness.tracker.start();
  try {
    await flush();
    assert.equal(harness.listenerReady, false);
    assert.equal(await harness.tracker.recordLoadedText("remote update\n"), false);
    assert.equal(harness.checkCalls, 0);
  } finally {
    stop();
    harness.cleanup();
  }
});

test("a disk reversion supersedes a changed version awaiting Host admission", async () => {
  const harness = makeHarness({ deferredCheck: true, deferredCheckOnCall: 4 });
  const stop = harness.tracker.start();
  try {
    await flush();
    harness.setDiskText("superseded\n");
    harness.emit({ dirPath: "/project/src", changedPath: harness.path });
    await flush();
    assert.ok(harness.resolveCheck);
    harness.setDiskText("base\n");
    harness.emit({ dirPath: "/project/src", changedPath: harness.path });
    await flush();
    harness.resolveCheck({ accepted: [{ path: harness.path, relativePath: "src/file.ts" }], refused: [] });
    await flush();
    assert.equal(useEditFlowStore.getState().workspaces[harness.workspaceKey], undefined,
      "the superseded text must not enter the tracker after disk returned to its saved base");
  } finally {
    stop();
    harness.cleanup();
  }
});

test("a repeated latest version wins an A-B-A burst during Host admission", async () => {
  const harness = makeHarness({ deferredCheck: true, deferredCheckOnCall: 4 });
  const stop = harness.tracker.start();
  try {
    await flush();
    harness.setDiskText("A\n");
    harness.emit({ dirPath: "/project/src", changedPath: harness.path });
    await flush();
    assert.ok(harness.resolveCheck);
    harness.setDiskText("B\n");
    harness.emit({ dirPath: "/project/src", changedPath: harness.path });
    await flush();
    harness.setDiskText("A\n");
    harness.emit({ dirPath: "/project/src", changedPath: harness.path });
    await flush();
    harness.resolveCheck({ accepted: [{ path: harness.path, relativePath: "src/file.ts" }], refused: [] });
    await flush();
    const entry = useEditFlowStore.getState().workspaces[harness.workspaceKey];
    assert.equal(entry?.files[0]?.latest, "A\n");
    assert.equal(entry?.revision, 1, "only the latest observation may be admitted");
  } finally {
    stop();
    harness.cleanup();
  }
});
