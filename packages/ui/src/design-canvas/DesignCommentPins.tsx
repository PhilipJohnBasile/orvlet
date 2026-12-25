// Pinned comments on a design canvas prototype (specs/design-mode.md, row 2889): numbered pins on elements of the prototype, a note
// for each, a status (open, sent, applied, gone) and one action that sends the open notes to the agent. The comments are the task's
// element comments (specs/element-feedback.md) anchored by element id, so they persist with the task and survive edits to the file.
import { useCallback, useEffect, useMemo, useState } from "react";
import { buildMarkupElementTarget, type ElementCommentResolution, type ElementSnapshot } from "@orvlet/shared";
import { MessageSquarePlusIcon, SendIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { buildDesignPins, DESIGN_PIN_POLL_MS, designPinsAwaitAgent, type DesignPin } from "./designPins.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export interface DesignPinsApi {
  available: boolean;
  pins: DesignPin[];
  elements: ReadonlyArray<{ id: string; tag: string; text: string }>;
  unsent: number;
  add: (elementId: string, note: string) => Promise<boolean>;
  send: () => Promise<void>;
}

export function useDesignPins(tab: ArtifactSidePaneTab, path: string, fileVersion: string | undefined): DesignPinsApi {
  const resolution = useWorkspaceServicesResolution(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const service = resolution.services.reviewCommentService;
  const remoteSessionId = resolution.remoteSessionId ?? tab.remoteSessionId;
  const comments = useReviewComments({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  }, { ms: DESIGN_PIN_POLL_MS, when: designPinsAwaitAgent });
  const supported = Boolean(service && typeof service.elementSnapshot === "function");
  const [snapshot, setSnapshot] = useState<ElementSnapshot | null>(null);
  const [resolutions, setResolutions] = useState<readonly ElementCommentResolution[]>([]);

  useEffect(() => {
    if (!service || !supported) return;
    let cancelled = false;
    service
      .elementSnapshot({ workspacePath: tab.workspacePath, path })
      .then((next) => !cancelled && setSnapshot(next))
      .catch((error: unknown) => {
        if (!cancelled) logger.warn("[design-pins] reading the prototype failed", { error: error instanceof Error ? error.message : "unknown" });
      });
    return () => {
      cancelled = true;
    };
  }, [fileVersion, path, service, supported, tab.workspacePath]);

  useEffect(() => {
    if (!service || !supported || !tab.taskId) return;
    let cancelled = false;
    service
      .resolveElements({ taskId: tab.taskId, workspacePath: tab.workspacePath })
      .then((next) => !cancelled && setResolutions(next))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [comments.comments, fileVersion, service, supported, tab.taskId, tab.workspacePath]);

  const pins = useMemo(() => buildDesignPins(comments.comments, path, new Map(resolutions.map((entry) => [entry.id, entry])), snapshot?.sha256), [comments.comments, path, resolutions, snapshot?.sha256]);
  const unsent = useMemo(
    () => comments.comments.filter((comment) => comment.status === "open" && comment.sentAt === undefined && comment.anchor.kind === "element").length,
    [comments.comments],
  );
  const add = useCallback(
    async (elementId: string, note: string) => {
      if (!snapshot) return false;
      try {
        const target = buildMarkupElementTarget(snapshot, elementId);
        const saved = await comments.add({ kind: "element", path, documentKind: snapshot.kind, documentSha256: snapshot.sha256, target }, note);
        return Boolean(saved);
      } catch (error) {
        toast(error instanceof Error ? error.message : "That element cannot take a comment.", { variant: "warning" });
        return false;
      }
    },
    [comments, path, snapshot],
  );
  const send = useCallback(async () => {
    const count = await comments.send("unsent");
    if (count > 0) toast(count === 1 ? "Sent 1 pinned comment to the agent" : `Sent ${count} pinned comments to the agent`);
  }, [comments]);
  return { available: supported && comments.available, pins, elements: snapshot?.elements ?? [], unsent, add, send };
}

export function DesignPinsPanel({ api }: { api: DesignPinsApi }) {
  const [elementId, setElementId] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  if (!api.available) return null;
  const chosen = elementId || api.elements[0]?.id || "";
  return (
    <section className="space-y-1 rounded-md border border-border p-2" data-testid="design-pins" aria-label="Pinned comments">
      <div className="flex items-center gap-2 text-ui-sm">
        <span className="font-medium text-foreground">{`Comments (${api.pins.length})`}</span>
        <Button
          size="xs"
          variant="outline"
          className="ml-auto"
          disabled={api.unsent === 0 || busy}
          data-testid="design-pins-send"
          onClick={() => {
            setBusy(true);
            void api.send().finally(() => setBusy(false));
          }}
        >
          <SendIcon className="size-3.5" aria-hidden="true" />
          {api.unsent === 1 ? "Send 1 to the agent" : `Send ${api.unsent} to the agent`}
        </Button>
      </div>
      {api.elements.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">Give the prototype's elements ids (the agent does this in design mode) to pin comments on them.</p>
      ) : (
        <form
          className="flex flex-wrap items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (!chosen || !note.trim() || busy) return;
            setBusy(true);
            void api
              .add(chosen, note.trim())
              .then((ok) => ok && setNote(""))
              .finally(() => setBusy(false));
          }}
        >
          <Select value={chosen} onValueChange={(nextValue) => setElementId(nextValue)}>
<SelectTrigger size="sm" className="h-7 max-w-48 text-ui-sm" aria-label="Element to pin" data-testid="design-pin-element">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {api.elements.map((element) => (
              <SelectItem value={element.id} key={element.id}>{`#${element.id} <${element.tag}> ${element.text.slice(0, 24)}`}</SelectItem>
            ))}
          </SelectContent>
</Select>
          <input
            aria-label="Comment on the element"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="What should change here?"
            className="h-7 min-w-40 flex-1 rounded-md border border-input-border bg-transparent px-2 text-ui-sm text-foreground"
            data-testid="design-pin-note"
          />
          <Button size="xs" type="submit" disabled={!note.trim() || busy} data-testid="design-pin-add">
            Pin
          </Button>
        </form>
      )}
      <ol className="space-y-0.5">
        {api.pins.map((pin) => (
          <li key={pin.id} className="flex items-center gap-2 text-ui-sm" data-testid="design-pin-item" data-number={pin.number} data-status={pin.status} data-needs-you={pin.needsYou ? "true" : "false"} data-element={pin.elementId}>
            <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-ui-xs text-primary-foreground">{pin.number}</span>
            <span className="min-w-0 flex-1 truncate" title={pin.note}>{pin.note}</span>
            <span className="shrink-0 text-foreground-subtle">{`#${pin.elementId}`}</span>
            {pin.needsYou ? (
              <span className="shrink-0 rounded bg-primary px-1.5 text-primary-foreground" data-testid="design-pin-needs-you" title={pin.agentReply}>
                Needs you
              </span>
            ) : null}
            <span className="shrink-0 rounded bg-surface px-1.5 text-foreground-subtle" data-testid="design-pin-status">{PIN_STATUS_LABEL[pin.status]}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

const PIN_STATUS_LABEL = { open: "Open", sent: "Sent", applied: "Applied", gone: "Element gone" } as const;

/** Numbered badges over the prototype's elements; positions are read from the guest page and scaled by the board zoom. */
export function DesignPinOverlay({ pins, webviewRef, zoom, version }: { pins: DesignPin[]; webviewRef: { current: HTMLElement | null }; zoom: number; version: string | undefined }) {
  const [rects, setRects] = useState<Record<string, { x: number; y: number }>>({});
  const key = pins.map((pin) => `${pin.id}:${pin.elementId}`).join("|");
  useEffect(() => {
    const webview = webviewRef.current as (HTMLElement & { executeJavaScript?: (code: string) => Promise<unknown> }) | null;
    if (!webview?.executeJavaScript || pins.length === 0) return;
    let cancelled = false;
    let ready = true;
    const measure = () => {
      // executeJavaScript throws before the guest's dom-ready, and the guest is replaced when the file changes.
      if (!ready || cancelled) return;
      const code = `(${JSON.stringify(pins.map((pin) => pin.elementId))}).map((id) => { const el = document.getElementById(id); const r = el && el.getBoundingClientRect(); return r ? { id, x: r.left + window.scrollX, y: r.top + window.scrollY } : null; })`;
      try {
        Promise.resolve(webview.executeJavaScript?.(code))
          .then((result) => {
            if (cancelled || !Array.isArray(result)) return;
            const next: Record<string, { x: number; y: number }> = {};
            for (const entry of result) if (entry && typeof entry.id === "string") next[entry.id] = { x: Number(entry.x), y: Number(entry.y) };
            setRects(next);
          })
          .catch(() => undefined);
      } catch {
        // The guest is not ready (or is gone); the next dom-ready measures again.
      }
    };
    const onReady = () => {
      ready = true;
      measure();
    };
    webview.addEventListener("dom-ready", onReady);
    webview.addEventListener("did-finish-load", onReady);
    measure();
    return () => {
      cancelled = true;
      webview.removeEventListener("dom-ready", onReady);
      webview.removeEventListener("did-finish-load", onReady);
    };
  }, [key, pins, version, webviewRef]);
  return (
    <>
      {pins.map((pin) => {
        const at = rects[pin.elementId];
        if (!at || pin.status === "gone") return null;
        return (
          <span
            key={pin.id}
            className="pointer-events-none absolute z-10 inline-flex size-5 items-center justify-center rounded-full bg-primary text-ui-xs font-medium text-primary-foreground shadow"
            style={{ left: Math.max(0, at.x * zoom - 4), top: Math.max(0, at.y * zoom - 4) }}
            data-testid="design-pin-badge"
            data-number={pin.number}
            data-status={pin.status}
          >
            {pin.number}
          </span>
        );
      })}
    </>
  );
}

const PIN_PICK_PREFIX = "__orvlet_design_pin:";

/** The script the host runs in the guest while Comment mode is on. It only reports the clicked element's id; it never writes anywhere. */
export const DESIGN_PIN_SCRIPT = `(() => {
  if (window.__orvletDesignPin) return;
  const report = (payload) => console.log(${JSON.stringify(PIN_PICK_PREFIX)} + JSON.stringify(payload));
  const withId = (node) => (node && node.closest ? node.closest("[id]") : null);
  const over = (event) => { const el = withId(event.target); if (el) el.style.outline = "2px dashed #db2777"; };
  const out = (event) => { const el = withId(event.target); if (el) el.style.outline = ""; };
  const click = (event) => { const el = withId(event.target); if (!el) return; event.preventDefault(); event.stopPropagation(); el.style.outline = ""; report({ id: el.id }); };
  document.addEventListener("mouseover", over);
  document.addEventListener("mouseout", out);
  document.addEventListener("click", click, true);
  window.__orvletDesignPin = { off() { document.removeEventListener("mouseover", over); document.removeEventListener("mouseout", out); document.removeEventListener("click", click, true); delete window.__orvletDesignPin; } };
})()`;

const PIN_OFF_SCRIPT = "(() => { if (window.__orvletDesignPin) window.__orvletDesignPin.off(); })()";

export function parseDesignPinPick(message: string): string | null {
  if (!message.startsWith(PIN_PICK_PREFIX)) return null;
  try {
    const value = JSON.parse(message.slice(PIN_PICK_PREFIX.length)) as { id?: unknown };
    if (typeof value.id === "string" && value.id.length > 0 && value.id.length <= 256) return value.id;
  } catch {
    // Not one of ours.
  }
  return null;
}

/**
 * Comment mode on the canvas (row 2889b): while on, clicking an element with an id in the prototype opens a small dialog to pin a note
 * to that element. Uses the same injected-script pattern as direct edit (the guest only reports; the host creates the comment).
 */
export function DesignCommentMode({ api, webviewRef, mountUrl }: { api: DesignPinsApi; webviewRef: { current: HTMLElement | null }; mountUrl: string | undefined }) {
  const [on, setOn] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const webview = webviewRef.current as (HTMLElement & { executeJavaScript?: (code: string) => Promise<unknown> }) | null;
    if (!on || !webview) return;
    const run = (code: string) => {
      try {
        void Promise.resolve(webview.executeJavaScript?.(code)).catch(() => undefined);
      } catch {
        // Not ready yet; dom-ready injects it.
      }
    };
    const inject = () => run(DESIGN_PIN_SCRIPT);
    const onMessage = (event: Event) => {
      const id = parseDesignPinPick(String((event as Event & { message?: string }).message ?? ""));
      if (id) setPicked(id);
    };
    webview.addEventListener("dom-ready", inject);
    webview.addEventListener("console-message", onMessage);
    inject();
    return () => {
      webview.removeEventListener("dom-ready", inject);
      webview.removeEventListener("console-message", onMessage);
      run(PIN_OFF_SCRIPT);
    };
  }, [on, mountUrl, webviewRef]);
  if (!api.available) return null;
  const element = picked ? api.elements.find((entry) => entry.id === picked) : undefined;
  const close = () => {
    setPicked(null);
    setNote("");
  };
  return (
    <>
      <Button
        size="xs"
        variant={on ? "default" : "outline"}
        aria-pressed={on}
        data-testid="design-comment-mode"
        onClick={() => {
          setOn(!on);
          close();
        }}
      >
        <MessageSquarePlusIcon className="size-3.5" aria-hidden="true" /> {on ? "Commenting" : "Comment"}
      </Button>
      {on && picked ? (
        <form
          role="dialog"
          aria-label="Pin a comment"
          className="flex flex-wrap items-center gap-1 rounded-md border border-border p-2"
          data-testid="design-pin-dialog"
          data-element={picked}
          onSubmit={(event) => {
            event.preventDefault();
            if (!note.trim() || busy) return;
            setBusy(true);
            void api
              .add(picked, note.trim())
              .then((ok) => ok && close())
              .finally(() => setBusy(false));
          }}
        >
          <span className="text-ui-sm text-foreground">{`#${picked}${element ? ` <${element.tag}>` : ""}`}</span>
          <input
            autoFocus
            aria-label="Comment on the clicked element"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="What should change here?"
            className="h-7 min-w-40 flex-1 rounded-md border border-input-border bg-transparent px-2 text-ui-sm text-foreground"
            data-testid="design-pin-dialog-note"
          />
          <Button size="xs" type="submit" disabled={!note.trim() || busy} data-testid="design-pin-dialog-add">
            Pin
          </Button>
          <Button size="xs" type="button" variant="outline" onClick={close} data-testid="design-pin-dialog-cancel">
            Cancel
          </Button>
        </form>
      ) : null}
    </>
  );
}
