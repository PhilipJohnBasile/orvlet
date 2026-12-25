import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { DEFAULT_FILE_ARTIFACT_POLL_MS, liveMountOption, type FileArtifactOptions } from "./fileArtifactOptions.js";
import type {
  ArtifactSummary,
  ArtifactVersionSummary,
} from "@orvlet/services";
import {
  parseLiveArtifactDeclaration,
  type LiveArtifactDeclaration,
} from "@orvlet/shared/live-artifacts";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import type { ArtifactSidePaneTab, FileArtifactTarget } from "./artifactSidePaneTab.js";
import { decodeBase64, decodeText } from "./artifactBytes.js";
import { artifactVersionBytes, type LoadedArtifactVersion } from "./artifactVersionBytes.js";


export interface FileArtifactState {
  summary: ArtifactSummary | null;
  versions: ArtifactVersionSummary[];
  /** Selected historical version; null follows the latest. */
  viewingHash: string | null;
  content: LoadedArtifactVersion | null;
  entryText: string | null;
  mountUrl: string | null;
  /** Capabilities the shown version declares (specs/live-artifacts.md); null for ordinary artifacts. */
  liveDeclaration: LiveArtifactDeclaration | null;
  error: string | null;
  fileMissing: boolean;
}

function emptyFileArtifactState(): FileArtifactState {
  return {
    summary: null, versions: [], viewingHash: null, content: null, entryText: null,
    mountUrl: null, liveDeclaration: null, error: null, fileMissing: false,
  };
}

/**
 * Version capture, live reload and mounting for a file artifact (specs/artifacts.md). Content always
 * comes from the workspace Host; Main receives authorized file tickets or validated version bytes.
 */
export function useFileArtifact(
  tab: ArtifactSidePaneTab,
  target: FileArtifactTarget,
  isVisible: boolean,
  options?: FileArtifactOptions,
) {
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_FILE_ARTIFACT_POLL_MS;
  const allowLive = options?.live !== false;
  const platform = usePlatform();
  const { services, remoteSessionId } = useWorkspaceServicesResolution(
    tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity,
  );
  const artifactService = services.artifactService;
  const fileService = services.fileService;
  const readOnly = isTaskWindow();
  const lastStatRef = useRef<string | null>(null);
  const loadScope = useMemo(() => ({ active: false, capturing: false }), [
    services, artifactService, fileService, platform.artifacts, allowLive, tab.taskId,
    tab.workspacePath, tab.workspaceIdentity, tab.remoteSessionId, remoteSessionId, target.path,
  ]);
  // A render can replace the owner before passive effects reset state. Keep the complete accepted
  // projection tagged with its load scope so no old summary/hash is usable in that replacement.
  const [projection, setProjection] = useState(() => ({
    scope: loadScope, state: emptyFileArtifactState(),
  }));
  const projectionCurrent = projection.scope === loadScope;
  const state = projectionCurrent ? projection.state : emptyFileArtifactState();
  const setState = useCallback((update: SetStateAction<FileArtifactState>) => {
    if (!loadScope.active) return;
    setProjection((current) => {
      if (!loadScope.active) return current;
      const accepted = current.scope === loadScope ? current.state : emptyFileArtifactState();
      return { scope: loadScope, state: typeof update === "function" ? update(accepted) : update };
    });
  }, [loadScope]);
  const scope = { taskId: tab.taskId };

  const refreshVersions = useCallback(
    async (artifactId: string) => {
      if (!artifactService) return;
      const versions = await artifactService.listVersions({ taskId: tab.taskId, artifactId });
      if (loadScope.active) setState((current) => ({ ...current, versions }));
    },
    [artifactService, loadScope, setState, tab.taskId],
  );

  const capture = useCallback(async () => {
    if (!artifactService || !loadScope.active || loadScope.capturing) return;
    loadScope.capturing = true;
    try {
      const summary = readOnly
        ? (await artifactService.listArtifacts({ taskId: tab.taskId })).find(
            (artifact) => artifact.path === target.path,
          )
        : (await artifactService.captureVersion({ taskId: tab.taskId, path: target.path })).artifact;
      if (!loadScope.active) return;
      if (!summary) throw new Error("This file has no saved artifact version for this task.");
      setState((current) => ({ ...current, summary, error: null, fileMissing: false }));
      await refreshVersions(summary.artifactId);
    } catch (error) {
      if (!loadScope.active) return;
      const message = error instanceof Error ? error.message : String(error);
      setState((current) => ({
        ...current,
        error: message,
        fileMissing: /ENOENT|no such file/i.test(message),
      }));
    } finally {
      loadScope.capturing = false;
    }
  }, [artifactService, loadScope, readOnly, refreshVersions, setState, tab.taskId, target.path]);

  useEffect(() => {
    loadScope.active = true;
    lastStatRef.current = null;
    setState(emptyFileArtifactState());
    // The baseline is the file as it was before the first capture: a change made before the first
    // poll still differs from it and is captured (specs/artifacts.md, "Live reload").
    if (readOnly) void capture();
    else
      void fileService
        .stat({ path: target.path })
        .then((stat) => {
          if (loadScope.active && lastStatRef.current === null) lastStatRef.current = `${stat.size ?? -1}:${stat.mtimeMs ?? -1}`;
        })
        .catch(() => undefined)
        .finally(() => void capture());
    return () => { loadScope.active = false; };
  }, [capture, fileService, loadScope, readOnly, setState, target.path]);

  // Live reload: poll the file's size and mtime through the workspace's file service.
  useEffect(() => {
    if (!isVisible || state.viewingHash !== null) return;
    let disposed = false;
    const timer = setInterval(() => {
      // A task-window viewer follows the owner's saved metadata without capturing workspace files.
      if (readOnly) { void capture(); return; }
      void fileService
        .stat({ path: target.path })
        .then((stat) => {
          if (disposed || !loadScope.active) return;
          const signature = `${stat.size ?? -1}:${stat.mtimeMs ?? -1}`;
          if (lastStatRef.current !== null && lastStatRef.current !== signature) void capture();
          lastStatRef.current = signature;
        })
        .catch(() => {
          if (disposed || !loadScope.active) return;
          setState((current) => (current.fileMissing ? current : { ...current, fileMissing: true }));
        });
    }, pollIntervalMs);
    return () => { disposed = true; clearInterval(timer); };
  }, [capture, fileService, isVisible, loadScope, pollIntervalMs, readOnly, setState, state.viewingHash, target.path]);

  const shownHash = state.viewingHash ?? state.summary?.latestVersionHash ?? null;
  const summary = state.summary;
  const approvedKey = summary?.approvedCdnUrls.join("\n") ?? "";

  useEffect(() => {
    if (!projectionCurrent || !artifactService || !summary || !shownHash || (readOnly && summary.path !== target.path)) return;
    let cancelled = false;
    void (async () => {
      try {
        let content = artifactVersionBytes(await artifactService.readVersion({
          encoding: "binary-v1",
          fileMount: Boolean(platform.artifacts?.mountTicket && !readOnly && !tab.workspaceIdentity?.trim()
            && !tab.remoteSessionId && !remoteSessionId),
          allowLive,
          taskId: tab.taskId,
          artifactId: summary.artifactId,
          versionHash: shownHash,
        }));
        if (cancelled || !loadScope.active) return;
        if (content.artifactId !== summary.artifactId || content.versionHash !== shownHash) throw new Error("Artifact version identity changed");
        let mountUrl: string | null = null;
        if (content.fileTicket) {
          if (!platform.artifacts?.mountTicket) throw new Error("Artifact file mounting is unavailable");
          const result = await platform.artifacts.mountTicket({ ticket: content.fileTicket });
          if (cancelled || !loadScope.active) return;
          if (result.status === "mounted") mountUrl = result.mount.url;
          else {
            content = artifactVersionBytes(await artifactService.readVersion({ encoding: "binary-v1", fileMount: false,
              taskId: tab.taskId, artifactId: summary.artifactId, versionHash: shownHash }));
            if (cancelled || !loadScope.active) return;
            if (content.fileTicket || content.artifactId !== summary.artifactId || content.versionHash !== shownHash) {
              throw new Error("Artifact fallback identity changed");
            }
          }
        }
        const entry = content.files.find((file) => file.path === content.entry);
        const entryText =
          entry && summary.kind !== "image" ? decodeText(entry.data) : null;
        // A declaration makes this version a live artifact with its own origin and the live bridge
        // (specs/live-artifacts.md); without one it is an ordinary artifact with no bridge.
        const liveDeclaration =
          summary.kind === "html" && entryText !== null ? parseLiveArtifactDeclaration(entryText) : null;
        if (!mountUrl && platform.artifacts && (summary.kind === "html" || summary.kind === "svg" || summary.kind === "image")) {
          const mounted = await platform.artifacts.mount({
            scopeKey: summary.taskKey,
            versionHash: content.versionHash,
            entry: content.entry,
            files: content.files.map((file) => ({ path: file.path, data: file.data })),
            approvedCdnUrls: approvedKey ? approvedKey.split("\n") : [],
            ...liveMountOption(liveDeclaration, summary.artifactId, { live: allowLive }),
            // Encrypted at rest: Main keeps this copy in memory only (specs/encrypted-storage.md).
            ...(content.encryptedAtRest === true ? { memoryOnly: true } : {}),
            ...(tab.workspaceIdentity?.trim() || tab.remoteSessionId ? { remoteWorkspace: true } : {}),
          });
          mountUrl = mounted.url;
        }
        if (!cancelled && loadScope.active) {
          setState((current) => ({ ...current, content, entryText, mountUrl, liveDeclaration, error: null }));
        }
        if (!readOnly && !cancelled && loadScope.active && mountUrl && !summary.hasThumbnail && platform.artifacts) {
          const thumbnail = await platform.artifacts.captureThumbnail({ url: mountUrl });
          if (thumbnail.pngBase64 && !cancelled && loadScope.active) {
            await artifactService.setThumbnail({ taskId: tab.taskId, artifactId: summary.artifactId, pngBase64: thumbnail.pngBase64 });
          }
        }
      } catch (error) {
        logger.warn("[artifacts] could not load a version", { error: String(error) });
        if (!cancelled && loadScope.active) {
          setState((current) => ({ ...current, error: error instanceof Error ? error.message : String(error) }));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // summary identity changes on every capture; the version hash and approvals decide reloads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifactService, shownHash, approvedKey, summary?.artifactId, platform.artifacts, tab.taskId, loadScope, projectionCurrent, readOnly, setState, target.path]);

  const actions = {
    viewVersion: (hash: string | null) => setState((current) => ({ ...current, viewingHash: hash })),
    restore: async (hash: string) => {
      if (!artifactService || !summary) return;
      const result = await artifactService.restoreVersion({ ...scope, artifactId: summary.artifactId, versionHash: hash });
      lastStatRef.current = null;
      setState((current) => ({ ...current, summary: result.artifact, viewingHash: null }));
      await refreshVersions(summary.artifactId);
    },
    toggleStar: async () => {
      if (!artifactService || !summary) return;
      const next = await artifactService.setStarred({ ...scope, artifactId: summary.artifactId, starred: !summary.starred });
      setState((current) => ({ ...current, summary: next }));
    },
    setApprovedCdnUrls: async (urls: string[]) => {
      if (!artifactService || !summary) return;
      const next = await artifactService.setApprovedCdnUrls({ ...scope, artifactId: summary.artifactId, urls });
      setState((current) => ({ ...current, summary: next }));
    },
    readVersionText: async (hash: string): Promise<string | null> => {
      if (!artifactService || !summary) return null;
      const content = await artifactService.readVersion({ ...scope, artifactId: summary.artifactId, versionHash: hash });
      const entry = content.files.find((file) => file.path === content.entry);
      return entry ? decodeText(decodeBase64(entry.dataBase64)) : null;
    },
    /** Every file of a version, entry first (specs/publishing.md). */
    readVersionFiles: async (hash: string): Promise<Array<{ path: string; dataBase64: string }>> => {
      if (!artifactService || !summary) throw new Error("Artifacts are not available for this workspace");
      const content = await artifactService.readVersion({ ...scope, artifactId: summary.artifactId, versionHash: hash });
      const files = content.files.map((file) => ({ path: file.path, dataBase64: file.dataBase64 }));
      return [...files.filter((file) => file.path === content.entry), ...files.filter((file) => file.path !== content.entry)];
    },
  };

  return { state, shownHash, available: Boolean(artifactService), actions };
}
