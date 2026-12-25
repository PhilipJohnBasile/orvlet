// Editable motion on the design canvas (specs/editable-motion.md, "Interface"): picker, player,
// transport controls, scoped text and value edits, undo/redo and a bounded MP4 export.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent } from "react";
import {
  MOTION_CONFLICT_PREFIX,
  MOTION_STALE_PREFIX,
  createMotionPlayback,
  evaluateMotionFrame,
  motionDurationMs,
  reduceMotionPlayback,
  starterMotionDocument,
  type MotionDocument,
  type MotionOperation,
  type MotionPlaybackAction,
  type MotionState,
  type MotionSummary,
} from "@orvlet/shared/motion";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { MotionEditor } from "./MotionEditor.js";
import { MotionFrameSvg, seconds } from "./MotionFrameSvg.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

export function MotionBar({ tab }: { tab: ArtifactSidePaneTab }) {
  const platform = usePlatform();
  const { artifactService } = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const scope = useMemo(
    () => ({
      taskId: tab.taskId,
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    }),
    [tab.taskId, tab.workspacePath, tab.workspaceIdentity],
  );
  const [list, setList] = useState<MotionSummary[]>([]);
  const [docId, setDocId] = useState("");
  const [state, setState] = useState<MotionState | null>(null);
  const [images, setImages] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [exporting, setExporting] = useState(false);
  const [disclosures, setDisclosures] = useState<Array<{ elementId: string }> | null>(null);
  const [stale, setStale] = useState(false);
  const document = state?.document ?? null;

  const documentRef = useRef<MotionDocument | null>(document);
  documentRef.current = document;
  const pendingPath = useRef<string | null>(null);

  const [playback, dispatch] = useReducer(
    (current: ReturnType<typeof createMotionPlayback>, action: MotionPlaybackAction | { type: "load"; document: MotionDocument }) =>
      action.type === "load" ? createMotionPlayback(action.document) : reduceMotionPlayback(documentRef.current!, current, action),
    undefined,
    () => createMotionPlayback(starterMotionDocument()),
  );
  const refreshList = useCallback(async () => {
    if (!artifactService?.listMotion) return;
    try {
      const listed = await artifactService.listMotion(scope);
      setList(listed);
      setDocId((current) => (listed.some((entry) => entry.docId === current) ? current : listed[0]?.docId ?? ""));
    } catch (error) {
      logger.warn("[motion] listing failed", error);
    }
  }, [artifactService, scope]);
  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  const load = useCallback(
    async (id: string, versionHash?: string) => {
      if (!artifactService?.readMotion || !id) return;
      const next = await artifactService.readMotion({ ...scope, docId: id, ...(versionHash ? { versionHash } : {}) });
      setState(next);
      setStale(false);
      dispatch({ type: "load", document: next.document });
    },
    [artifactService, scope],
  );
  useEffect(() => {
    if (!docId) {
      setState(null);
      return;
    }
    void load(docId).catch((error) => setMessage(error instanceof Error ? error.message : String(error)));
  }, [docId, load]);

  // Asset previews for image elements.
  const assetKey = document ? JSON.stringify(document.assets) : "";
  useEffect(() => {
    let active = true;
    if (!document || !artifactService?.readMotionAsset || !state) return;
    void (async () => {
      const next: Record<string, string> = {};
      for (const assetId of Object.keys(document.assets)) {
        const read = await artifactService.readMotionAsset!({ ...scope, docId: state.docId, assetId }).catch(() => null);
        if (read) next[assetId] = `data:image/png;base64,${read.dataBase64}`;
      }
      if (active) setImages(next);
    })();
    return () => {
      active = false;
    };
    // The asset set, not the whole document, decides when previews reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetKey, artifactService, scope, state?.docId]);

  // Time advances only while playing, one animation frame at a time, with a bounded step.
  useEffect(() => {
    if (!playback.playing) return;
    let handle = 0;
    let last = performance.now();
    const step = (now: number) => {
      dispatch({ type: "tick", deltaMs: Math.min(100, now - last) });
      last = now;
      handle = requestAnimationFrame(step);
    };
    handle = requestAnimationFrame(step);
    return () => cancelAnimationFrame(handle);
  }, [playback.playing]);

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setMessage("");
    try {
      await work();
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      setMessage(text);
      setStale(text.startsWith(MOTION_STALE_PREFIX) || text.startsWith(MOTION_CONFLICT_PREFIX));
    } finally {
      setBusy(false);
    }
  };

  if (!artifactService?.createMotion) return null;

  const edit = (operations: MotionOperation[]) =>
    act(async () => {
      if (!state) return;
      const next = await artifactService.editMotion!({
        ...scope,
        docId: state.docId,
        baseVersionHash: state.versionHash,
        operations,
      });
      setState(next);
      dispatch({ type: "load", document: next.document });
      await refreshList();
    });

  const moveHead = (method: "undoMotion" | "redoMotion") =>
    act(async () => {
      if (!state) return;
      const next = await artifactService[method]!({ ...scope, docId: state.docId, expectedHeadHash: state.headHash });
      setState(next);
      dispatch({ type: "load", document: next.document });
    });

  const create = () =>
    act(async () => {
      const made = await artifactService.createMotion!({
        ...scope,
        requestId: globalThis.crypto.randomUUID(),
        document: starterMotionDocument(),
      });
      await refreshList();
      setDocId(made.docId);
      setState(made);
      dispatch({ type: "load", document: made.document });
    });

  const exportMp4 = (acceptDisclosures: boolean) =>
    act(async () => {
      if (!state || !platform.artifacts?.chooseSavePath) {
        setMessage("Choosing a save location is not available here.");
        return;
      }
      // A disclosure retry reuses the destination the user already chose.
      const reuse = acceptDisclosures ? pendingPath.current : null;
      const chosen = reuse
        ? ({ status: "chosen", path: reuse } as const)
        : await platform.artifacts.chooseSavePath({ suggestedName: state.document.title, extension: "mp4" });
      pendingPath.current = null;
      if (chosen.status !== "chosen") return; // Cancelled: nothing reaches the Host.
      setExporting(true);
      setDisclosures(null);
      try {
        const result = await artifactService.exportMotion!({
          ...scope,
          docId: state.docId,
          versionHash: state.versionHash,
          destinationPath: chosen.path,
          ...(acceptDisclosures ? { acceptDisclosures: true } : {}),
          jobId: `export-${state.docId}`,
        });
        setMessage(`Exported ${result.frames} frames, ${(result.bytes / 1024 / 1024).toFixed(1)} MB to ${result.path}.`);
        await load(state.docId, state.versionHash);
        toast("MP4 exported.");
      } catch (error) {
        const found = (error as { disclosures?: Array<{ elementId: string }> }).disclosures;
        if (Array.isArray(found) && found.length > 0) {
          setDisclosures(found);
          pendingPath.current = chosen.path;
        }
        throw error;
      } finally {
        setExporting(false);
      }
    });

  const cancelExport = () => {
    if (!state) return;
    void artifactService.cancelMotionExport?.({ ...scope, docId: state.docId, jobId: `export-${state.docId}` });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, select")) return;
    if (event.key === " ") {
      event.preventDefault();
      dispatch({ type: "toggle" });
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      dispatch({ type: "step", frames: 1 });
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      dispatch({ type: "step", frames: -1 });
    } else if (event.key === "Home") {
      event.preventDefault();
      dispatch({ type: "restart" });
    }
  };

  const frame = document ? evaluateMotionFrame(document, playback.timeMs) : null;
  const total = document ? motionDurationMs(document) : 0;

  return (
    <div className="space-y-1 border-b border-border px-2 py-1 text-ui-sm" data-testid="motion-bar">
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-foreground-subtle">Animations</span>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => void create()} data-testid="motion-new">
          New animation
        </Button>
        <Select value={toSelectValue(docId)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setDocId(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Animation" data-testid="motion-select">
<SelectValue />
</SelectTrigger>
<SelectContent>
          {list.length === 0 ? <SelectItem value={SELECT_EMPTY_VALUE}>None yet</SelectItem> : null}
          {list.map((entry) => (
            <SelectItem value={entry.docId} key={entry.docId}>
              {entry.title}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
        {/* Animations the agent created or revised (CreateMotion / EditMotion) while this tab was open. */}
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              await refreshList();
              if (docId) await load(docId);
            })
          }
          data-testid="motion-refresh"
        >
          Refresh
        </Button>
        {state ? (
          <>
            <Button size="xs" variant="outline" disabled={busy || !state.canUndo || state.versionHash !== state.headHash} onClick={() => void moveHead("undoMotion")} data-testid="motion-undo">
              Undo
            </Button>
            <Button size="xs" variant="outline" disabled={busy || !state.canRedo || state.versionHash !== state.headHash} onClick={() => void moveHead("redoMotion")} data-testid="motion-redo">
              Redo
            </Button>
            <Button size="xs" variant="outline" disabled={busy || exporting} onClick={() => void exportMp4(false)} data-testid="motion-export">
              Export MP4…
            </Button>
            {exporting ? (
              <Button size="xs" variant="outline" onClick={cancelExport} data-testid="motion-export-cancel">
                Cancel export
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
      {document && frame && state ? (
        <div
          className="space-y-1 outline-none focus-visible:ring-1"
          tabIndex={0}
          role="group"
          aria-label="Animation player. Space plays or pauses, Left and Right step a frame, Home restarts."
          onKeyDown={onKeyDown}
          data-testid="motion-player"
        >
          <MotionFrameSvg frame={frame} images={images} />
          <div className="flex flex-wrap items-center gap-1">
            <Button size="xs" variant="outline" onClick={() => dispatch({ type: "toggle" })} data-testid="motion-play">
              {playback.playing ? "Pause" : "Play"}
            </Button>
            <Button size="xs" variant="outline" onClick={() => dispatch({ type: "restart" })} data-testid="motion-restart">
              Restart
            </Button>
            <input
              type="range"
              aria-label="Time"
              aria-valuetext={`${seconds(playback.timeMs)} of ${seconds(total)}`}
              min={0}
              max={total}
              step={Math.max(1, Math.round(1000 / document.fps))}
              value={Math.round(playback.timeMs)}
              onChange={(event) => dispatch({ type: "seek", timeMs: Number(event.target.value) })}
              data-testid="motion-scrub"
            />
            <span className="font-mono text-ui-xs" data-testid="motion-time">
              {seconds(playback.timeMs)} / {seconds(total)}
            </span>
            {document.scenes.map((scene, index) => (
              <Button
                key={scene.id}
                size="xs"
                variant={playback.sceneIndex === index ? "default" : "outline"}
                aria-pressed={playback.sceneIndex === index}
                onClick={() => dispatch({ type: "selectScene", index })}
                data-testid={`motion-scene-${index}`}
              >
                {scene.name}
              </Button>
            ))}
            {playback.audio ? (
              <Button size="xs" variant="outline" onClick={() => dispatch({ type: "mute", muted: !playback.audio!.muted })} data-testid="motion-mute">
                {playback.audio.muted ? "Unmute" : "Mute"}
              </Button>
            ) : null}
          </div>
          <MotionEditor document={document} busy={busy} onEdit={(operations) => void edit(operations)} />
          <p className="text-ui-xs text-foreground-subtle" data-testid="motion-version">
            Version {state.versions.findIndex((entry) => entry.hash === state.versionHash) + 1} of {state.versions.length}
            {state.exports.length > 0 ? `, ${state.exports.length} export${state.exports.length === 1 ? "" : "s"} (derived MP4 files)` : ""}
          </p>
        </div>
      ) : null}
      {message ? (
        <p role="status" className="text-ui-xs" data-testid="motion-message">
          {message}
        </p>
      ) : null}
      {stale && state ? (
        <Button size="xs" variant="outline" onClick={() => void act(() => load(state.docId))} data-testid="motion-reload">
          Reload latest
        </Button>
      ) : null}
      {disclosures ? (
        <div data-testid="motion-disclosures" className="text-ui-xs">
          <p>The exporter draws printable ASCII only. These elements contain other characters: {disclosures.map((item) => item.elementId).join(", ")}.</p>
          <Button size="xs" variant="outline" onClick={() => void exportMp4(true)} data-testid="motion-export-accept">
            Export with ? substitution
          </Button>
        </div>
      ) : null}
    </div>
  );
}
