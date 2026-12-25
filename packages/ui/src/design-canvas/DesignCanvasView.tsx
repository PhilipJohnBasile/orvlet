// Design canvas (specs/design-canvas.md): the task's HTML prototypes at device sizes and its slide
// decks as 16:9 slides on one board, with starter files, presenting and a separate window.
// Prototypes render only in the artifact sandbox; slides use the sanitized Markdown renderer.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppWindowIcon, MinusIcon, PlusIcon } from "lucide-react";
import type { ArtifactSummary } from "@orvlet/services";
import {
  DESIGN_DEVICE_PRESETS,
  clampDesignZoom,
  designComposerSuggestion,
  type DesignDevicePreset,
  type DesignDocumentKind,
} from "@orvlet/shared/design-canvas";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import { logger } from "@/logger.js";
import { buildDesignBoard, projectRelativePath } from "./designCanvasModel.js";
import { useDesignImplementation } from "./useDesignImplementation.js";
import { DesignVariationsRow } from "./DesignVariationsRow.js";
import { groupDesignVariants, parseVariantPath } from "./designVariants.js";
import { DesignPrototypeFrame, DesignSlideDeck, designFileTarget } from "./DesignCanvasFrames.js";
import { DesignHandoffButton } from "./DesignHandoff.js";
import { DesignInputsButton } from "./DesignInputs.js";
import { DesignImportBundleButton } from "./DesignShareControl.js";
import { DesignOutputsMenu } from "./DesignOutputsMenu.js";
import { outputFrameDevice, outputFromSource } from "./designOutputs.js";
import { DesignDraftsBar } from "./DesignDraftsBar.js";
import { DesignPresentation } from "./DesignPresentation.js";
import { DesignSystemsBar } from "./DesignSystemsBar.js";
import { MotionBar } from "./MotionBar.js";
import { MovieProjectBar } from "./MovieProjectBar.js";
import { AudioStudioBar } from "./AudioStudioBar.js";
import { GamePlaytestBar } from "./GamePlaytestBar.js";
import { GameEngineBar } from "./GameEngineBar.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

/** A task window's read-only Host lease refuses starter files (specs/design-canvas.md). */
export const DESIGN_READ_ONLY_WINDOW_NOTE =
  "Read-only window: start prototypes and slide decks in the main window.";

/** The board re-lists the task's artifacts this often while visible (specs/design-canvas.md). */
const BOARD_POLL_MS = 5_000;

export function DesignCanvasView({
  tab,
  isVisible,
}: {
  tab: ArtifactSidePaneTab;
  isVisible: boolean;
}) {
  const platform = usePlatform();
  const opener = useArtifactOpener();
  const services = useWorkspaceServices(
    tab.workspacePath,
    tab.remoteSessionId,
    tab.workspaceIdentity,
  );
  const artifactService = services.artifactService;
  const chooseDesign = useDesignImplementation(tab);
  const [decisionId, setDecisionId] = useState("");
  const boardScope = useMemo(
    () => ({ active: false }),
    [artifactService, tab.taskId, tab.workspacePath, tab.workspaceIdentity, tab.remoteSessionId],
  );
  useLayoutEffect(() => {
    boardScope.active = true;
    return () => {
      boardScope.active = false;
    };
  }, [boardScope]);
  const [projection, setProjection] = useState<{
    scope: typeof boardScope;
    artifacts: ArtifactSummary[];
  } | null>(null);
  const artifacts = projection?.scope === boardScope ? projection.artifacts : null;
  const [device, setDevice] = useState<DesignDevicePreset>(DESIGN_DEVICE_PRESETS[0]!);
  const [zoom, setZoom] = useState(0.4);
  const [busy, setBusy] = useState(false);
  const [presenting, setPresenting] = useState<{
    slides: string[];
    title: string;
    path: string;
    startIndex: number;
    /** The document showing the canvas when Present was pressed (a popped-out pane's own). */
    hostDocument: Document;
  } | null>(null);
  const [sources, setSources] = useState<ReadonlyMap<string, string>>(() => new Map());
  const onSource = useCallback((path: string, source: string | undefined) => {
    setSources((current) => {
      if (current.get(path) === source) return current;
      const next = new Map(current);
      if (source === undefined) next.delete(path);
      else next.set(path, source);
      return next;
    });
  }, []);
  const [createdSocial, setCreatedSocial] = useState<ReadonlyMap<string, string>>(() => new Map());
  const frameDevice = (path: string) => {
    const declared = outputFromSource(sources.get(path));
    const session = createdSocial.get(path);
    return outputFrameDevice(declared ?? (session ? outputFromSource(`<meta name="orvlet-output" content="social-${session}">`) : null), device);
  };
  const rootRef = useRef<HTMLDivElement | null>(null);

  const refresh = useCallback(async () => {
    if (!artifactService) return;
    try {
      let artifacts = await artifactService.listArtifacts({ taskId: tab.taskId });
      // Variant files the agent wrote are plain files; register the ones that exist so the Variations row can show them.
      const known = new Set(artifacts.map((entry) => entry.path));
      const found: ArtifactSummary[] = [];
      for (const entry of artifacts) {
        if (!/(^|\/)design\/[^/]*\.html$/u.test(entry.path) || parseVariantPath(entry.path)) continue;
        for (const letter of ["a", "b", "c"]) {
          const path = entry.path.replace(/\.html$/u, `.variant-${letter}.html`);
          if (known.has(path)) continue;
          try {
            const captured = (await artifactService.captureVersion({ taskId: tab.taskId, path })).artifact;
            if (captured) found.push(captured);
          } catch {
            // The variant does not exist (yet).
          }
        }
      }
      if (found.length > 0) artifacts = [...artifacts, ...found];
      if (boardScope.active) setProjection({ scope: boardScope, artifacts });
    } catch (error) {
      logger.warn("[design-canvas] listing artifacts failed", error);
    }
  }, [artifactService, boardScope, tab.taskId]);

  useEffect(() => {
    if (!isVisible) return;
    void refresh();
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void refresh();
    }, BOARD_POLL_MS);
    return () => clearInterval(timer);
  }, [isVisible, refresh]);

  if (!artifactService || !platform.artifacts) {
    return (
      <p className="p-4 text-ui-sm text-muted-foreground">
        The design canvas needs the desktop app&apos;s artifact sandbox.
      </p>
    );
  }

  const create = async (kind: DesignDocumentKind, socialId?: string, draft = false): Promise<string | null> => {
    if (!artifactService.createDesignDocument) {
      toast("This workspace's host cannot create design files yet.", { variant: "warning" });
      return null;
    }
    setBusy(true);
    try {
      const result = await artifactService.createDesignDocument({
        taskId: tab.taskId,
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        kind,
        ...(draft ? { location: "draft" as const } : {}),
      });
      await refresh();
      const relative = projectRelativePath(tab.workspacePath, result.path);
      if (socialId) setCreatedSocial((current) => new Map(current).set(result.path, socialId));
      if (!socialId) toast(`Created ${relative}. Ask the agent: "${designComposerSuggestion(kind, relative)}…"`);
      return relative;
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
      return null;
    } finally {
      setBusy(false);
    }
  };

  const workspaceIdentity = tab.workspaceIdentity?.trim();
  const local =
    !tab.remoteSessionId && (!workspaceIdentity || workspaceIdentity === tab.workspacePath);
  const canOpenWindow = Boolean(platform.openTaskWindow) && local && !isTaskWindow();
  const canCreate = !isTaskWindow();
  const board = buildDesignBoard(artifacts ?? []);
  const groupedPrototypes = groupDesignVariants(board.prototypes);
  const decisions = (artifacts ?? []).filter((artifact) => artifact.kind === "markdown");
  const decision = decisions.find((artifact) => artifact.artifactId === decisionId);

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col" data-testid="design-canvas">
      <div className="flex flex-wrap items-center gap-1 border-b border-border px-2 py-1">
        {canCreate ? (
          <>
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void create("prototype", undefined, true)}
              data-testid="design-new-prototype"
            >
              <PlusIcon className="size-3.5" /> New prototype
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void create("slides", undefined, true)}
              data-testid="design-new-deck"
            >
              <PlusIcon className="size-3.5" /> New slide deck
            </Button>
            <DesignImportBundleButton tab={tab} disabled={busy} create={() => create("prototype")} />
            <DesignOutputsMenu tab={tab} disabled={busy} create={(kind, _output, socialId) => create(kind, socialId)} />
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void create("scene")} data-testid="design-new-scene">
              <PlusIcon className="size-3.5" /> New editable scene
            </Button>
          </>
        ) : (
          <span className="text-ui-sm text-foreground-subtle" data-testid="design-read-only-note">
            {DESIGN_READ_ONLY_WINDOW_NOTE}
          </span>
        )}
        <Select value={device.id} onValueChange={(nextValue) => setDevice(
              DESIGN_DEVICE_PRESETS.find((preset) => preset.id === nextValue) ??
                DESIGN_DEVICE_PRESETS[0]!,
            )}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Device" data-testid="design-device">
<SelectValue />
</SelectTrigger>
<SelectContent>
          {DESIGN_DEVICE_PRESETS.map((preset) => (
            <SelectItem value={preset.id} key={preset.id}>
              {preset.label}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
        <Button
          size="xs"
          variant="ghost"
          aria-label="Zoom out"
          onClick={() => setZoom((value) => clampDesignZoom(value - 0.1))}
        >
          <MinusIcon className="size-3.5" />
        </Button>
        <span className="w-10 text-center text-ui-xs text-foreground-subtle">
          {Math.round(zoom * 100)}%
        </span>
        <Button
          size="xs"
          variant="ghost"
          aria-label="Zoom in"
          onClick={() => setZoom((value) => clampDesignZoom(value + 0.1))}
        >
          <PlusIcon className="size-3.5" />
        </Button>
        {canCreate ? <DesignInputsButton tab={tab} target={sources.size === 1 ? ([...sources.keys()][0] ?? null) : null} /> : null}
        {canCreate ? <DesignHandoffButton tab={tab} sources={sources} /> : null}
        {canOpenWindow ? (
          <Button
            size="xs"
            variant="ghost"
            className="ml-auto"
            onClick={() =>
              platform.openTaskWindow?.({
                taskId: tab.taskId,
                workspacePath: tab.workspacePath,
                view: "design",
              })
            }
            data-testid="design-open-window"
          >
            <AppWindowIcon className="size-3.5" /> Open in a window
          </Button>
        ) : null}
      </div>
      {!isTaskWindow() ? (
        <div className="flex items-center gap-2 border-b border-border px-2 py-1 text-ui-sm">
          <label htmlFor={`design-decision-${tab.taskId}`}>Decision document</label>
          <Select value={toSelectValue(decisionId)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setDecisionId(nextValue); }}>
<SelectTrigger size="sm" className="h-7 min-w-0 text-ui-sm" id={`design-decision-${tab.taskId}`} data-testid="design-decision-document">
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE}>Choose a saved Markdown document</SelectItem>
            {decisions.map((artifact) => (
              <SelectItem value={artifact.artifactId} key={artifact.artifactId}>
                {artifact.title}
              </SelectItem>
            ))}
          </SelectContent>
</Select>
        </div>
      ) : null}
      {!isTaskWindow() ? <DesignDraftsBar tab={tab} artifacts={artifacts ?? []} onSaved={() => void refresh()} /> : null}
      {!isTaskWindow() ? (
        <DesignSystemsBar tab={tab} prototypes={board.prototypes} onApplied={() => void refresh()} />
      ) : null}
      {!isTaskWindow() ? <MotionBar tab={tab} /> : null}
      {!isTaskWindow() ? <MovieProjectBar tab={tab} /> : null}
      {!isTaskWindow() ? <AudioStudioBar tab={tab} /> : null}
      {!isTaskWindow() ? <GamePlaytestBar tab={tab} /> : null}
      {!isTaskWindow() ? <GameEngineBar tab={tab} /> : null}
      <div className="min-h-0 flex-1 space-y-6 overflow-auto bg-muted/30 p-4">
        {artifacts !== null && board.prototypes.length === 0 && board.decks.length === 0 ? (
          <p className="text-ui-base text-foreground-subtle" data-testid="design-empty">
            No prototypes or slide decks in this task yet. Start one above, or ask the agent to
            write an HTML page or a<span className="font-mono"> .slides.md</span> deck.
          </p>
        ) : null}
        {board.prototypes.length > 0 ? (
          <div className="flex flex-wrap items-start gap-4">
            {groupedPrototypes.bases.map((artifact) => (
              <div key={artifact.artifactId} className="max-w-full space-y-3">
              <DesignPrototypeFrame
                tab={tab}
                artifact={artifact}
                device={frameDevice(artifact.path)}
                zoom={zoom}
                isVisible={isVisible}
                onSource={onSource}
                onChoose={
                  !isTaskWindow() && decision
                    ? (artifactId, versionHash, preset) =>
                        void chooseDesign(artifactId, versionHash, preset, decision)
                    : undefined
                }
              />
              {groupedPrototypes.variants.has(artifact.path) ? (
                <DesignVariationsRow tab={tab} basePath={artifact.path} variants={groupedPrototypes.variants.get(artifact.path) ?? []} device={device} zoom={zoom} isVisible={isVisible} />
              ) : null}
              </div>
            ))}
          </div>
        ) : null}
        {board.decks.map((artifact) => (
          <DesignSlideDeck
            key={artifact.artifactId}
            tab={tab}
            artifact={artifact}
            zoom={zoom}
            isVisible={isVisible}
            onPresent={(slides, title, path, startIndex = 0) =>
              setPresenting({
                slides,
                title,
                path,
                startIndex,
                hostDocument: rootRef.current?.ownerDocument ?? document,
              })
            }
          />
        ))}
        {board.others.length > 0 && opener ? (
          <div className="flex flex-wrap gap-1">
            {board.others.map((artifact) => (
              <Button
                key={artifact.artifactId}
                size="xs"
                variant="outline"
                onClick={() => opener.open(designFileTarget(artifact), { taskId: tab.taskId })}
              >
                {artifact.title}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      {presenting ? (
        <DesignPresentation
          slides={presenting.slides}
          title={presenting.title}
          path={presenting.path}
          startIndex={presenting.startIndex}
          hostDocument={presenting.hostDocument}
          onExit={() => setPresenting(null)}
        />
      ) : null}
    </div>
  );
}
