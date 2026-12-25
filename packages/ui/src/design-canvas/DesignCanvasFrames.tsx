import { useEffect, useRef, useState } from "react";
import type { ArtifactSummary } from "@orvlet/services";
import type { DesignDevicePreset } from "@orvlet/shared/design-canvas";
import { Button } from "@/components/ui/button.js";
import type { ArtifactSidePaneTab, FileArtifactTarget } from "@/artifacts/artifactSidePaneTab.js";
import { ARTIFACT_WEBVIEW_PARTITION } from "@/artifacts/artifactWebview.js";
import { useFileArtifact } from "@/artifacts/useFileArtifact.js";
import { useDesktopZoomFactor } from "@/browser-use/useDesktopZoomFactor.js";
import { DesignEditToggle, useDesignDirectEdit } from "./DesignDirectEdit.js";
import { DesignVariationsRequest } from "./DesignVariationsRow.js";

import { DesignExportHtmlButton } from "./DesignExportHtml.js";
import { DesignExportImageControls } from "./DesignExportImage.js";
import { DesignShareControl } from "./DesignShareControl.js";
import { DesignTweaksPanel } from "./DesignTweaksPanel.js";
import { DesignCommentMode, DesignPinOverlay, DesignPinsPanel, useDesignPins } from "./DesignCommentPins.js";
import { DESIGN_FRAME_ARTIFACT_OPTIONS, designGuestZoomFactor } from "./designCanvasModel.js";

/** Each frame rechecks its file while the board is visible, without the live bridge. */
const FRAME_ARTIFACT_OPTIONS = DESIGN_FRAME_ARTIFACT_OPTIONS;
export const DESIGN_LIVE_NOTE =
  "Declares live capabilities; open it in the artifact pane to use them.";

export function designFileTarget(artifact: ArtifactSummary): FileArtifactTarget {
  return { kind: "file", path: artifact.path, title: artifact.title };
}

export function DesignPrototypeFrame(props: {
  tab: ArtifactSidePaneTab;
  artifact: ArtifactSummary;
  device: DesignDevicePreset;
  zoom: number;
  isVisible: boolean;
  onSource?: (path: string, source: string | undefined) => void;
  onChoose?: (artifactId: string, versionHash: string, device: DesignDevicePreset["id"]) => void;
}) {
  const { state } = useFileArtifact(
    props.tab,
    designFileTarget(props.artifact),
    props.isVisible,
    FRAME_ARTIFACT_OPTIONS,
  );
  const webviewRef = useRef<HTMLElement | null>(null);
  const [editing, setEditing] = useState(false);
  useDesignDirectEdit(props.tab, props.artifact.path, webviewRef, editing, state.mountUrl ?? undefined);
  const { onSource } = props;
  const sourcePath = props.artifact.path;
  useEffect(() => {
    onSource?.(sourcePath, state.entryText ?? undefined);
  }, [onSource, sourcePath, state.entryText]);
  const pins = useDesignPins(props.tab, props.artifact.path, state.content?.versionHash);
  const desktopZoomFactor = useDesktopZoomFactor();
  const guestZoom = designGuestZoomFactor(props.zoom, desktopZoomFactor);
  // Webviews need their own zoom factor; CSS transforms don't scale compositor output. The factor
  // includes the interface zoom, which Electron also carries into the guest when it changes.
  useEffect(() => {
    const webview = webviewRef.current as
      | (HTMLElement & { setZoomFactor?: (factor: number) => void })
      | null;
    if (!webview) return;
    const apply = () => {
      try {
        webview.setZoomFactor?.(guestZoom);
      } catch {
        // The guest may not be attached yet; dom-ready applies the zoom.
      }
    };
    apply();
    webview.addEventListener("dom-ready", apply);
    return () => webview.removeEventListener("dom-ready", apply);
  }, [guestZoom, state.mountUrl]);
  return (
    <figure className="space-y-1" data-testid="design-prototype">
      <figcaption className="text-ui-sm text-foreground-subtle">
        {props.artifact.title} · {props.device.label} {props.device.width}×{props.device.height}
        {state.liveDeclaration ? (
          <span data-testid="design-live-note"> · {DESIGN_LIVE_NOTE}</span>
        ) : null}
      </figcaption>
      <DesignEditToggle on={editing} onChange={setEditing} />
      <DesignCommentMode api={pins} webviewRef={webviewRef} mountUrl={state.mountUrl ?? undefined} />
      <DesignVariationsRequest tab={props.tab} path={props.artifact.path} />

      <DesignExportHtmlButton path={props.artifact.path} source={state.entryText ?? undefined} />
      <DesignExportImageControls path={props.artifact.path} source={state.entryText ?? undefined} device={props.device} webviewRef={webviewRef} />
      <DesignShareControl tab={props.tab} path={props.artifact.path} versionHash={state.content?.versionHash} />
      {props.onChoose ? (
        <Button
          size="xs"
          variant="outline"
          data-testid="design-choose-implementation"
          disabled={!state.content || !state.summary || state.fileMissing || Boolean(state.error)}
          title={state.content?.versionHash}
          onClick={() =>
            state.content &&
            props.onChoose?.(state.content.artifactId, state.content.versionHash, props.device.id)
          }
        >
          Choose for implementation
        </Button>
      ) : null}
      {/* Content box: the border sits outside, so the guest gets exactly the device size × zoom. */}
      <div
        className="relative box-content shrink-0 overflow-hidden rounded-md border border-border bg-white shadow-sm"
        style={{ width: props.device.width * props.zoom, height: props.device.height * props.zoom }}
        data-testid="design-prototype-viewport"
        data-device={props.device.id}
        data-device-width={props.device.width}
        data-device-height={props.device.height}
        data-guest-zoom={guestZoom}
      >
        {state.mountUrl ? (
          <webview
            key={state.mountUrl}
            ref={(element) => {
              webviewRef.current = element as HTMLElement | null;
            }}
            src={state.mountUrl}
            partition={ARTIFACT_WEBVIEW_PARTITION}
            className="h-full w-full bg-white"
            data-testid="design-prototype-webview"
          />
        ) : (
          <p className="p-4 text-ui-sm text-muted-foreground">
            {state.fileMissing ? "The file is no longer available." : (state.error ?? "Loading…")}
          </p>
        )}
        <DesignPinOverlay pins={pins.pins} webviewRef={webviewRef} zoom={props.zoom} version={state.content?.versionHash} />
      </div>
      <DesignTweaksPanel tab={props.tab} path={props.artifact.path} entryText={state.entryText} webviewRef={webviewRef} mountUrl={state.mountUrl} />
      <DesignPinsPanel api={pins} />
    </figure>
  );
}

export { DesignSlideDeck } from "./DesignSlideDeck.js";
