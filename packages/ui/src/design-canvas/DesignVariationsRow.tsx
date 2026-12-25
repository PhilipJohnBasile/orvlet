// Side-by-side design variations (specs/design-mode.md, row 2892): the "Show 3 directions" request, and the Variations row that shows
// each variant file next to its base prototype with its rationale, "Use this direction" and "Merge into draft".
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LayoutGridIcon, MousePointerClickIcon, Trash2Icon } from "lucide-react";
import type { ArtifactSummary } from "@orvlet/services";
import { DesignMarkupEditError, listDesignMarkupPartIds, replaceDesignMarkupElement } from "@orvlet/shared";
import type { DesignDevicePreset } from "@orvlet/shared/design-canvas";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { ARTIFACT_WEBVIEW_PARTITION } from "@/artifacts/artifactWebview.js";
import { useFileArtifact } from "@/artifacts/useFileArtifact.js";
import { useDesktopZoomFactor } from "@/browser-use/useDesktopZoomFactor.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { recordSharedDesignRevision } from "./designShare.js";
import { DESIGN_FRAME_ARTIFACT_OPTIONS, designGuestZoomFactor } from "./designCanvasModel.js";
import { DESIGN_VARIANT_PICK_OFF_SCRIPT, DESIGN_VARIANT_PICK_SCRIPT, parseDesignVariantPick } from "./designVariantPick.js";
import { buildVariantMergeRequest, isRemovableVariantPath, buildVariationsRequest, parseDesignVariant, parseVariantPath } from "./designVariants.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

function useSendToAgent(tab: ArtifactSidePaneTab) {
  const resolution = useWorkspaceServicesResolution(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const remoteSessionId = resolution.remoteSessionId ?? tab.remoteSessionId;
  const comments = useReviewComments({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
  return useCallback(
    async (text: string, done: string) => {
      const sent = await comments.sendPrompt(text, []);
      if (sent.ok) toast(done);
      else toast(sent.reason || "The request could not be sent.", { variant: "warning" });
    },
    [comments],
  );
}

/** The "Show 3 directions" button on a prototype frame. */
export function DesignVariationsRequest({ tab, path }: { tab: ArtifactSidePaneTab; path: string }) {
  const send = useSendToAgent(tab);
  const [busy, setBusy] = useState(false);
  if (parseVariantPath(path)) return null;
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={busy}
      data-testid="design-variations-request"
      onClick={() => {
        setBusy(true);
        void send(buildVariationsRequest(path), "Asked the agent for three directions").finally(() => setBusy(false));
      }}
    >
      <LayoutGridIcon className="size-3.5" aria-hidden="true" /> Show 3 directions
    </Button>
  );
}

function DesignVariantFrame(props: {
  tab: ArtifactSidePaneTab;
  artifact: ArtifactSummary;
  basePath: string;
  device: DesignDevicePreset;
  zoom: number;
  isVisible: boolean;
  onRemoved: (path: string) => void;
}) {
  const { tab, artifact, basePath } = props;
  const { state } = useFileArtifact(tab, { kind: "file", path: artifact.path, title: artifact.title }, props.isVisible, DESIGN_FRAME_ARTIFACT_OPTIONS);
  const resolution = useWorkspaceServicesResolution(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const files = resolution.services.fileService;
  const send = useSendToAgent(tab);
  const desktopZoomFactor = useDesktopZoomFactor();
  const guestZoom = designGuestZoomFactor(props.zoom, desktopZoomFactor);
  const info = state.entryText ? parseDesignVariant(state.entryText) : null;
  const letter = parseVariantPath(artifact.path)?.letter.toUpperCase() ?? "";
  const [part, setPart] = useState("");
  const [busy, setBusy] = useState(false);
  const partIds = useMemo(() => (state.entryText ? listDesignMarkupPartIds(state.entryText) : []), [state.entryText]);
  const [partId, setPartId] = useState("");
  const [picking, setPicking] = useState(false);
  const webviewRef = useRef<HTMLElement | null>(null);
  const mountUrl = state.mountUrl;

  // Pick part (row 2892d): while on, clicking an element with an id inside the variant sets the part select to that id.
  useEffect(() => {
    const webview = webviewRef.current as (HTMLElement & { executeJavaScript?: (code: string) => Promise<unknown> }) | null;
    if (!picking || !webview) return;
    const run = (code: string) => {
      try {
        void Promise.resolve(webview.executeJavaScript?.(code)).catch(() => undefined);
      } catch {
        // Not ready yet; dom-ready injects it.
      }
    };
    const inject = () => run(DESIGN_VARIANT_PICK_SCRIPT);
    const onMessage = (event: Event) => {
      const id = parseDesignVariantPick(String((event as Event & { message?: string }).message ?? ""));
      if (id) setPartId(id);
    };
    webview.addEventListener("dom-ready", inject);
    webview.addEventListener("console-message", onMessage);
    inject();
    return () => {
      webview.removeEventListener("dom-ready", inject);
      webview.removeEventListener("console-message", onMessage);
      run(DESIGN_VARIANT_PICK_OFF_SCRIPT);
    };
  }, [picking, mountUrl]);

  const usePart = async () => {
    if (!files || !partId) return;
    setBusy(true);
    try {
      const variant = await files.readWorkspaceTextFile({ workspaceRoot: tab.workspacePath, path: artifact.path });
      const base = await files.readWorkspaceTextFile({ workspaceRoot: tab.workspacePath, path: basePath });
      if (variant.status !== "ok" || base.status !== "ok") throw new Error("A file could not be read.");
      const content = replaceDesignMarkupElement(base.content, variant.content, partId);
      const written = await files.writeWorkspaceTextFile({ workspaceRoot: tab.workspacePath, path: basePath, content, expectedSha256: base.version.sha256 });
      if (written.status === "saved") void recordSharedDesignRevision(files, tab.workspacePath, basePath, "use-part");
      toast(written.status === "saved" ? `Brought ${partId} from direction ${info?.label ?? letter}` : "The prototype changed meanwhile; try again.", written.status === "saved" ? undefined : { variant: "warning" });
    } catch (error) {
      if (error instanceof DesignMarkupEditError) toast(error.message, { variant: "warning" });
      else {
        logger.warn("[design-variants] using a part failed", { error: error instanceof Error ? error.message : "unknown" });
        toast("The part could not be applied.", { variant: "warning" });
      }
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!files?.deleteWorkspaceFile || !isRemovableVariantPath(tab.workspacePath, artifact.path)) return;
    if (!window.confirm(`Remove variant ${info?.label ?? letter}? The file ${artifact.path} is deleted from the project.`)) return;
    setBusy(true);
    try {
      const current = await files.readWorkspaceTextFile({ workspaceRoot: tab.workspacePath, path: artifact.path });
      if (current.status !== "ok") throw new Error("The variant could not be read.");
      const result = await files.deleteWorkspaceFile({ workspaceRoot: tab.workspacePath, path: artifact.path, expectedSha256: current.version.sha256 });
      if (result.status === "deleted") props.onRemoved(artifact.path);
      toast(result.status === "deleted" ? `Removed variant ${info?.label ?? letter}` : result.message, result.status === "deleted" ? undefined : { variant: "warning" });
    } catch (error) {
      logger.warn("[design-variants] removing a variant failed", { error: error instanceof Error ? error.message : "unknown" });
      toast("The variant could not be removed.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const use = async () => {
    if (!files) return;
    setBusy(true);
    try {
      const variant = await files.readWorkspaceTextFile({ workspaceRoot: tab.workspacePath, path: artifact.path });
      const base = await files.readWorkspaceTextFile({ workspaceRoot: tab.workspacePath, path: basePath });
      if (variant.status !== "ok" || base.status !== "ok") throw new Error("A file could not be read.");
      const written = await files.writeWorkspaceTextFile({
        workspaceRoot: tab.workspacePath,
        path: basePath,
        content: variant.content,
        expectedSha256: base.version.sha256,
      });
      if (written.status === "saved") void recordSharedDesignRevision(files, tab.workspacePath, basePath, "use-direction");
      toast(written.status === "saved" ? `Using direction ${info?.label ?? letter}` : "The prototype changed meanwhile; try again.", written.status === "saved" ? undefined : { variant: "warning" });
    } catch (error) {
      logger.warn("[design-variants] using a direction failed", { error: error instanceof Error ? error.message : "unknown" });
      toast("The direction could not be applied.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <figure className="space-y-1" data-testid="design-variant" data-variant-path={artifact.path} data-variant-label={info?.label ?? letter}>
      <figcaption className="max-w-[28rem] text-ui-sm text-foreground-subtle" data-testid="design-variant-caption">
        <span className="font-medium text-foreground">{info?.label ?? letter}</span>
        {info?.rationale ? ` · ${info.rationale}` : ` · ${artifact.title}`}
      </figcaption>
      <div
        className="relative box-content shrink-0 overflow-hidden rounded-md border border-border bg-white shadow-sm"
        style={{ width: props.device.width * props.zoom, height: props.device.height * props.zoom }}
        data-testid="design-variant-viewport"
      >
        {state.mountUrl ? (
          <webview
            key={state.mountUrl}
            ref={(element) => {
              webviewRef.current = element;
              const webview = element as (HTMLElement & { setZoomFactor?: (factor: number) => void }) | null;
              if (!webview) return;
              const apply = () => {
                try {
                  webview.setZoomFactor?.(guestZoom);
                } catch {
                  // Not attached yet; dom-ready applies it.
                }
              };
              webview.addEventListener("dom-ready", apply, { once: true });
            }}
            src={state.mountUrl}
            partition={ARTIFACT_WEBVIEW_PARTITION}
            className="h-full w-full bg-white"
            data-testid="design-variant-webview"
          />
        ) : (
          <p className="p-4 text-ui-sm text-muted-foreground">{state.fileMissing ? "The file is no longer available." : (state.error ?? "Loading…")}</p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <Button size="xs" variant="default" disabled={busy || !files || !state.content} data-testid="design-variant-use" onClick={() => void use()}>
          Use this direction
        </Button>
        <input
          aria-label="Part to merge"
          placeholder="Part to merge (for example the header)"
          value={part}
          onChange={(event) => setPart(event.target.value)}
          className="h-7 min-w-0 flex-1 rounded-md border border-input-border bg-transparent px-1 text-ui-sm text-foreground"
          data-testid="design-variant-part"
        />
        <Button
          size="xs"
          variant="outline"
          disabled={busy || !part.trim()}
          data-testid="design-variant-merge"
          onClick={() => {
            setBusy(true);
            void send(buildVariantMergeRequest(basePath, artifact.path, part), "Asked the agent to merge that part").then(() => setPart("")).finally(() => setBusy(false));
          }}
        >
          Merge into draft
        </Button>
        <Select value={toSelectValue(partId)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setPartId(nextValue); }}>
<SelectTrigger size="sm" className="h-7 max-w-[10rem] text-ui-sm" aria-label="Element to bring in" data-testid="design-variant-part-id">
<SelectValue />
</SelectTrigger>
<SelectContent>
          <SelectItem value={SELECT_EMPTY_VALUE}>Element id…</SelectItem>
          {partIds.map((id) => (
            <SelectItem value={id} key={id}>
              {id}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
        <Button size="xs" variant="outline" disabled={busy || !files || !partId} data-testid="design-variant-use-part" onClick={() => void usePart()}>
          Use this part
        </Button>
        <Button size="xs" variant={picking ? "default" : "outline"} aria-pressed={picking} disabled={!state.mountUrl} data-testid="design-variant-pick" onClick={() => setPicking(!picking)}>
          <MousePointerClickIcon className="size-3.5" aria-hidden="true" /> {picking ? "Picking" : "Pick part"}
        </Button>
        <Button size="xs" variant="outline" disabled={busy || !files?.deleteWorkspaceFile} data-testid="design-variant-remove" onClick={() => void remove()}>
          <Trash2Icon className="size-3.5" aria-hidden="true" /> Remove variant
        </Button>
      </div>
    </figure>
  );
}

/** The Variations row of one base prototype: its variants side by side at the same device size. */
export function DesignVariationsRow(props: {
  tab: ArtifactSidePaneTab;
  basePath: string;
  variants: readonly ArtifactSummary[];
  device: DesignDevicePreset;
  zoom: number;
  isVisible: boolean;
}) {
  // A removed variant stays in the artifact index; hide it here (a Variations row never lists a file the user deleted).
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  return (
    <section className="space-y-2" data-testid="design-variations" data-base-path={props.basePath} aria-label={`Variations of ${props.basePath}`}>
      <h3 className="text-ui-sm font-medium text-foreground">Variations of {props.basePath}</h3>
      <div className="flex items-start gap-4 overflow-x-auto pb-1">
        {props.variants.filter((artifact) => !removed.has(artifact.path)).map((artifact) => (
          <DesignVariantFrame key={artifact.artifactId} tab={props.tab} artifact={artifact} basePath={props.basePath} device={props.device} zoom={props.zoom} isVisible={props.isVisible} onRemoved={(path) => setRemoved((current) => new Set(current).add(path))} />
        ))}
      </div>
    </section>
  );
}
