// A2UI surfaces from external agents (specs/a2ui-surfaces.md): Orvlet's own renderer for the public
// A2UI basic catalogs (v0.8, v0.9, v1.0), drawn with Orvlet controls inside an untrusted, clipped frame. Text is
// React text; remote images, URLs, scripts and styles from the agent are never loaded. Inputs write
// only to the surface's local data model; an event action only prepares an editable draft.
import { useEffect, useMemo } from "react";
import { CodeIcon } from "lucide-react";
import { readA2uiDocument, withA2uiEdits, type A2uiSurface } from "@orvlet/shared/a2ui";
import { Button } from "@/components/ui/button.js";
import { useAnswerInteractionState } from "@/visualization/InteractiveAnswerState.js";
import { useCardRefusalLogStore } from "@/store/cardRefusalLogStore.js";
import { collectA2uiRefusals } from "./a2uiRefusals.js";
import { A2uiNode } from "./A2uiNode.js";
import { decodeEdits, Placeholder, type A2uiMcpBinding, type A2uiSurfaceScope, type SurfaceRuntime } from "./A2uiParts.js";

export type { A2uiSurfaceScope } from "./A2uiParts.js";

function SurfaceView({ surface, stateKey, sourceLabel, scope, mcp }: { surface: A2uiSurface; stateKey: string; sourceLabel: string; scope: A2uiSurfaceScope | null; mcp: A2uiMcpBinding | null }) {
  const [state, update] = useAnswerInteractionState(stateKey);
  const edits = useMemo(() => decodeEdits(state.values), [state.values]);
  const model = useMemo(() => withA2uiEdits(surface.dataModel, edits), [surface.dataModel, edits]);
  const runtime: SurfaceRuntime = {
    surface,
    mcp,
    model,
    sourceLabel,
    scope,
    ui: state.drafts ?? {},
    setValue: (pointer, value) => update((current) => ({ ...current, values: { ...current.values, [pointer]: JSON.stringify(value) } })),
    setUi: (key, value) => update((current) => ({ ...current, drafts: { ...current.drafts, [key]: value } })),
  };
  const edited = Object.keys(edits).length > 0;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-a2ui-surface={surface.surfaceId}>
      {!surface.catalogSupported ? (
        <Placeholder>This surface uses catalog {surface.catalogId.slice(0, 200)}, which Orvlet does not render.</Placeholder>
      ) : surface.rootId && surface.components.has(surface.rootId) ? (
        <A2uiNode id={surface.rootId} base={[]} depth={0} ancestors={[]} runtime={runtime} />
      ) : (
        <p className="text-ui-sm text-foreground-subtle" role="status">
          Waiting for the surface’s root component…
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-xs text-foreground-subtle">
          {surface.sendDataModel ? "Orvlet does not send this surface’s data back to the agent. " : ""}
          Values you change stay in this view.
        </span>
        {edited ? (
          <Button type="button" variant="ghost" size="xs" onClick={() => update((current) => ({ ...current, values: {} }))}>
            Reset values
          </Button>
        ) : null}
      </div>
    </div>
  );
}

const SOURCE_PREVIEW_CHARS = 16_000;

export function A2uiSurfaceBlock({ source, sourceLabel, stateKey, scope, mcp = null, refusalAttribution, streaming = false }: { source: string; sourceLabel: string; stateKey: string; scope: A2uiSurfaceScope | null; mcp?: A2uiMcpBinding | null; refusalAttribution?: { model?: string; profile?: string }; streaming?: boolean }) {
  const document = useMemo(() => readA2uiDocument(source), [source]);
  // A2UI refusals join the local card-refusal log (row 1954), attributed to the answer's model
  // when the caller knows it. The store dedupes per source, so remounts never recount.
  const recordRefusals = useCardRefusalLogStore((state) => state.record);
  const refusalModel = refusalAttribution?.model;
  const refusalProfile = refusalAttribution?.profile;
  useEffect(() => {
    // A fence still streaming is incomplete, not refused; only a finished surface is logged.
    if (streaming) return;
    const refusals = collectA2uiRefusals(document);
    if (refusals.length === 0) return;
    recordRefusals({
      scopeKey: stateKey,
      source,
      model: refusalModel,
      profile: refusalProfile,
      rejections: refusals.map((refusal) => ({
        cardType: refusal.cardType,
        firstFieldPath: refusal.firstFieldPath,
      })),
    });
  }, [document, recordRefusals, refusalModel, refusalProfile, source, stateKey, streaming]);
  const label = sourceLabel.slice(0, 120);
  return (
    <section
      className="my-2 flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-3 text-foreground"
      aria-label={`Agent interface from ${label}`}
      data-testid="a2ui-surface-block"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-ui-sm font-medium">From {label}</span>
        <span className="text-ui-xs text-foreground-subtle">Agent-provided interface · shown with Orvlet controls · nothing is sent without you</span>
      </div>
      <div className="max-h-128 min-w-0 overflow-auto" style={{ contain: "content" }}>
        {document.surfaces.length ? (
          <div className="flex min-w-0 flex-col gap-4">
            {document.surfaces.map((surface) => (
              <SurfaceView key={surface.surfaceId} surface={surface} stateKey={JSON.stringify([stateKey, surface.surfaceId])} sourceLabel={label} scope={scope} mcp={mcp} />
            ))}
          </div>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">No surface to show.</p>
        )}
      </div>
      {document.functionResponses.length ? (
        <div role="status" className="text-ui-sm text-foreground-subtle" data-a2ui-function-responses="">
          Answered {document.functionResponses.length} function {document.functionResponses.length === 1 ? "call" : "calls"} locally; responses are not sent.
        </div>
      ) : null}
      {document.notes.length ? (
        <div role="status" className="text-ui-sm text-foreground-subtle" data-a2ui-notes="">
          Some messages were not applied.{" "}
          {document.notes
            .slice(0, 8)
            .map((note) => (note.index === null ? note.message : `Message ${note.index + 1}: ${note.message}`))
            .join(" ")}
        </div>
      ) : null}
      <details className="text-ui-xs text-foreground-subtle">
        <summary className="inline-flex cursor-pointer items-center gap-1 rounded-sm">
          <CodeIcon className="size-3" />
          View messages
        </summary>
        <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-background p-3 font-mono text-ui-xs">
          {source.slice(0, SOURCE_PREVIEW_CHARS)}
        </pre>
      </details>
    </section>
  );
}

