// Editable motion on the Host that owns the workspace (specs/editable-motion.md): adds creation,
// scoped edits, undo/redo, versions and bounded MP4 export to an artifact service, after checking
// that the task belongs to the workspace (at admission and again before a change is committed).
import { createHash } from "node:crypto";
import {
  motionFromChartSnapshot,
  type MotionExportRecord,
  type MotionExportResult,
  type MotionState,
  type MotionSummary,
} from "@orvlet/shared/motion";
import type { DesignTaskWorkspaceCheck } from "../artifacts/designDocuments.js";
import type { IArtifactService } from "../artifacts/artifact.js";
import { exportMotionToMp4 } from "./motionExport.js";
import { createMotionStore, type MotionStore } from "./motionStore.js";

export interface MotionScope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function withMotion(
  service: IArtifactService,
  options: {
    isTaskWorkspace: DesignTaskWorkspaceCheck;
    rootDir: string | (() => string);
    now?: () => number;
    store?: MotionStore;
  },
): IArtifactService {
  const now = options.now ?? Date.now;
  const store = options.store ?? createMotionStore({ rootDir: options.rootDir, now });
  const jobs = new Map<string, AbortController>();

  const admit = async (params: MotionScope): Promise<string> => {
    if (typeof params?.taskId !== "string" || params.taskId.length === 0 || typeof params.workspacePath !== "string")
      throw new Error("Motion needs a task and a project folder.");
    const identity =
      typeof params.workspaceIdentity === "string" && params.workspaceIdentity.trim()
        ? params.workspaceIdentity.trim()
        : undefined;
    if (!(await options.isTaskWorkspace({ taskId: params.taskId, workspacePath: params.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) })))
      throw new Error("This task does not belong to that project.");
    // Identity wins over the path: equal paths on different remote workspaces never merge.
    return `m${sha256(`motion\0${identity ?? params.workspacePath}\0${params.taskId}`).slice(0, 48)}`;
  };

  return {
    ...service,
    createMotion: async (params) => {
      const taskKey = await admit(params);
      const document =
        params.snapshot !== undefined ? motionFromChartSnapshot(params.snapshot, sha256, params.snapshotOptions) : params.document;
      return store.create({ taskKey, requestId: params.requestId, document, ...(params.assets ? { assets: params.assets } : {}) });
    },
    readMotion: async (params) => {
      const taskKey = await admit(params);
      return store.read({ taskKey, docId: params.docId, ...(params.versionHash ? { versionHash: params.versionHash } : {}) });
    },
    listMotion: async (params): Promise<MotionSummary[]> => store.list({ taskKey: await admit(params) }),
    editMotion: async (params) => {
      const taskKey = await admit(params);
      return store.edit({
        taskKey,
        docId: params.docId,
        baseVersionHash: params.baseVersionHash,
        operations: params.operations,
        ...(params.rebase ? { rebase: true } : {}),
        ...(params.assets ? { assets: params.assets } : {}),
        beforeCommit: async () => void (await admit(params)),
      });
    },
    undoMotion: async (params): Promise<MotionState> =>
      store.undo({ taskKey: await admit(params), docId: params.docId, expectedHeadHash: params.expectedHeadHash }),
    redoMotion: async (params): Promise<MotionState> =>
      store.redo({ taskKey: await admit(params), docId: params.docId, expectedHeadHash: params.expectedHeadHash }),
    readMotionAsset: async (params) => {
      const taskKey = await admit(params);
      return { dataBase64: (await store.readAssetBytes({ taskKey, docId: params.docId, assetId: params.assetId })).toString("base64") };
    },
    exportMotion: async (params): Promise<MotionExportResult> => {
      const taskKey = await admit(params);
      const jobKey = `${taskKey}/${params.jobId ?? params.docId}`;
      if (jobs.has(jobKey)) throw new Error("An export of this document is already running.");
      const state = await store.read({ taskKey, docId: params.docId, versionHash: params.versionHash });
      const assets = await store.readAssets({ taskKey, docId: params.docId, versionHash: state.versionHash });
      const controller = new AbortController();
      jobs.set(jobKey, controller);
      try {
        const output = await exportMotionToMp4({
          document: state.document,
          assets,
          destinationPath: params.destinationPath,
          ...(params.acceptDisclosures ? { acceptDisclosures: true } : {}),
          signal: controller.signal,
        });
        const record: MotionExportRecord = {
          versionHash: state.versionHash,
          path: output.path,
          sha256: output.sha256,
          bytes: output.bytes,
          frames: output.frames,
          fps: output.fps,
          width: output.width,
          height: output.height,
          durationMs: output.durationMs,
          exportedAt: now(),
        };
        await store.recordExport({ taskKey, docId: params.docId, record });
        return { ...output, record };
      } finally {
        jobs.delete(jobKey);
      }
    },
    cancelMotionExport: async (params) => {
      const taskKey = await admit(params);
      const controller = jobs.get(`${taskKey}/${params.jobId ?? params.docId}`);
      controller?.abort();
      return { cancelled: controller !== undefined };
    },
  };
}
