// Inline, sandboxed HTML widget in an assistant message (specs/inline-visualization.md, "HTML
// widgets"). The HTML is mounted as a one-file artifact version and shown in the artifact partition's
// webview; it is never inserted into the Orvlet interface or evaluated here.
import { CodeIcon, PlayIcon, RotateCwIcon, SaveIcon, SquareIcon } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { ArtifactConsolePanel, ArtifactConsoleToggle, useArtifactConsole } from "@/artifacts/ArtifactConsole.js";
import { ARTIFACT_WEBVIEW_PARTITION } from "@/artifacts/artifactWebview.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { buildHtmlWidgetMount, htmlWidgetSlots, parseHtmlWidget } from "./htmlWidget.js";

/** Set around assistant message text only: widgets run for model answers, not for tool output. */
export interface HtmlWidgetScope {
  workspaceKey: string;
  taskId: string;
  responseKey?: string;
  /** The answer's project, for cards that save through the Local Host (specs/guided-study.md). */
  workspacePath?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  /** The session model at answer time, so a refused fenced card is attributed to it (row 1954). */
  refusalAttribution?: { model?: string; profile?: string };
  /**
   * Places an editable "fix this diagram" draft in the composer (row 2174); absent outside a
   * conversation, so a diagram in Settings or an artifact never offers it.
   */
  prepareDiagramRepair?: (text: string) => Promise<"placed" | "draft-in-use" | "busy" | "other-conversation" | "unavailable">;
}

export const HtmlWidgetScopeContext = createContext<HtmlWidgetScope | null>(null);

export function useHtmlWidgetScope(): HtmlWidgetScope | null {
  return useContext(HtmlWidgetScopeContext);
}

function SourceView(props: { code: string; note?: string }) {
  return (
    <div className="flex flex-col gap-1">
      {props.note ? <p className="text-ui-xs text-foreground-subtle">{props.note}</p> : null}
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded bg-background p-2 font-mono text-ui-xs text-foreground">
        {props.code}
      </pre>
    </div>
  );
}

export function HtmlWidgetBlock(props: { code: string; scope: HtmlWidgetScope | null }) {
  const { code, scope } = props;
  const platform = useOptionalPlatform();
  const artifacts = platform?.artifacts;
  const id = useId();
  const parsed = useMemo(() => parseHtmlWidget(code), [code]);
  const [showSource, setShowSource] = useState(false);
  const [mountUrl, setMountUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const live = useSyncExternalStore(
    useCallback((listener) => htmlWidgetSlots.subscribe(listener), []),
    () => htmlWidgetSlots.isLive(id),
    () => false,
  );
  const artifactConsole = useArtifactConsole(live ? mountUrl : null, consoleOpen);

  // A widget starts by itself while a slot is free; otherwise it waits for "Run widget".
  useEffect(() => {
    if (!parsed.ok || !artifacts || !scope) return;
    htmlWidgetSlots.acquire(id);
    return () => htmlWidgetSlots.release(id);
  }, [artifacts, id, parsed.ok, scope]);

  useEffect(() => {
    if (!live || !parsed.ok || !artifacts || !scope) {
      setMountUrl(null);
      return;
    }
    let cancelled = false;
    setError(null);
    void buildHtmlWidgetMount(parsed.widget, scope)
      .then((request) => artifacts.mount(request))
      .then((mounted) => {
        if (!cancelled) setMountUrl(mounted.url);
      })
      .catch((reason: unknown) => {
        logger.warn("[html-widget] mount failed", reason);
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [artifacts, live, parsed, scope]);

  const saveHtml = async () => {
    if (!platform?.saveFile) return;
    try {
      const result = await platform.saveFile({
        data: new TextEncoder().encode(code).buffer as ArrayBuffer,
        suggestedName: "widget.html",
      });
      if (result.success && result.path) toast(`Saved ${result.path}`);
      else if (result.error) toast(result.error, { variant: "warning" });
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "The widget could not be saved", { variant: "warning" });
    }
  };

  if (!parsed.ok) return <SourceView code={code} note={parsed.reason} />;
  if (!artifacts || !scope) {
    return <SourceView code={code} note="Widgets run in the desktop app, in a sandbox without network access." />;
  }
  const widget = parsed.widget;
  return (
    <div className="flex flex-col gap-1" data-testid="html-widget">
      <div className="flex flex-wrap items-center gap-1">
        <span className="min-w-0 truncate text-ui-xs text-foreground-subtle">{widget.title}</span>
        <div className="flex-1" />
        {live ? (
          <>
            <ArtifactConsoleToggle handle={artifactConsole} open={consoleOpen} onToggle={() => setConsoleOpen((open) => !open)} />
            <Button size="xs" variant="ghost" onClick={() => setReloadKey((key) => key + 1)}>
              <RotateCwIcon className="size-3.5" /> Reload
            </Button>
            <Button size="xs" variant="ghost" data-testid="html-widget-stop" onClick={() => htmlWidgetSlots.release(id)}>
              <SquareIcon className="size-3.5" /> Stop
            </Button>
          </>
        ) : null}
        <Button size="xs" variant="ghost" aria-pressed={showSource} onClick={() => setShowSource((value) => !value)}>
          <CodeIcon className="size-3.5" /> {showSource ? "Hide source" : "Show source"}
        </Button>
        {platform?.saveFile ? (
          <Button size="xs" variant="ghost" onClick={() => void saveHtml()}>
            <SaveIcon className="size-3.5" /> Save HTML…
          </Button>
        ) : null}
      </div>
      {showSource ? <SourceView code={code} /> : null}
      {error ? <p className="text-ui-xs text-destructive">{error}</p> : null}
      {live && mountUrl ? (
        <webview
          key={`${mountUrl}#${reloadKey}`}
          ref={artifactConsole.attach}
          src={mountUrl}
          partition={ARTIFACT_WEBVIEW_PARTITION}
          className="w-full rounded border border-border bg-white"
          style={{ height: widget.height }}
          data-testid="html-widget-webview"
        />
      ) : !live ? (
        <div
          className="flex items-center justify-center rounded border border-dashed border-border"
          style={{ height: Math.min(widget.height, 160) }}
        >
          <Button size="xs" variant="outline" data-testid="html-widget-run" onClick={() => htmlWidgetSlots.acquire(id, true)}>
            <PlayIcon className="size-3.5" /> Run widget
          </Button>
        </div>
      ) : (
        <div className="rounded border border-border" style={{ height: widget.height }} aria-busy="true" />
      )}
      {live && consoleOpen ? <ArtifactConsolePanel handle={artifactConsole} /> : null}
    </div>
  );
}
