// Direct edits on the design canvas (specs/design-mode.md, rows 2890 and 3319): with Edit on, users can edit text in place,
// move/resize, replace images, or delete elements both with an explicit `id` and without an `id` (via byte-exact structural path
// write-back in `htmlSourceEdit.ts`). The host injects a report-only script into the sandboxed guest and writes through the
// workspace's guarded file write with SHA-256 precondition and undo history.
import { useEffect, useRef, useState } from "react";
import { PencilIcon } from "lucide-react";
import {
  DESIGN_IMAGE_MAX_BYTES,
  DesignMarkupEditError,
  editDesignMarkupElement,
  sanitizeDesignStyleProperties,
  validateDesignImageDataUri,
  type DesignMarkupEdit,
} from "@orvlet/shared";
import { isDesignDraftPath } from "@orvlet/shared/design-canvas";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { recordSharedDesignRevision } from "./designShare.js";
import {
  applyHtmlSourceEdit,
  type HtmlSourcePath,
  type HtmlSourceStep,
} from "./htmlSourceEdit.js";

const EDIT_PREFIX = "__orvlet_design_edit:";
const MAX_SOURCE_PATH_DEPTH = 64;

/** The script the host runs in the guest while Edit is on. It only reports; it never writes anywhere itself. */
export const DESIGN_EDIT_SCRIPT = `(() => {
  if (window.__orvletDesignEdit) return;
  window.__orvletDesignEdit = true;
  const report = (payload) => console.log(${JSON.stringify(EDIT_PREFIX)} + JSON.stringify(payload));
  const IGNORED_TAGS = new Set(["HTML", "HEAD", "BODY", "SCRIPT", "STYLE"]);
  const isRuntimeNode = (node) => Boolean(node && node.getAttribute && node.getAttribute("data-orvlet-resize") === "true");
  const isEditableTarget = (node) => {
    let cur = node && node.nodeType === 1 ? node : node && node.parentElement ? node.parentElement : null;
    while (cur && cur !== document.documentElement) {
      if (isRuntimeNode(cur)) return null;
      if (!IGNORED_TAGS.has(cur.tagName)) return cur;
      cur = cur.parentElement;
    }
    return null;
  };
  const buildSourcePath = (el) => {
    const steps = [];
    let cur = el;
    while (cur && cur !== document.documentElement && steps.length < ${MAX_SOURCE_PATH_DEPTH}) {
      const parent = cur.parentElement;
      if (!parent) return null;
      const siblings = Array.from(parent.children).filter((child) => !isRuntimeNode(child));
      const index = siblings.indexOf(cur);
      if (index < 0) return null;
      steps.push({ tag: cur.tagName.toLowerCase(), index, siblings: siblings.length });
      cur = parent;
    }
    if (cur !== document.documentElement) return null;
    steps.reverse();
    return { steps, id: el.getAttribute("id"), className: el.getAttribute("class") };
  };
  const targetPayload = (el, extra) => {
    const sourcePath = buildSourcePath(el);
    return Object.assign(el.id ? { id: el.id } : {}, sourcePath ? { sourcePath } : {}, extra);
  };
  let selected = null;
  const outline = (el, on) => { if (el) el.style.outline = on ? "2px solid #2563eb" : ""; };
  document.addEventListener("mouseover", (event) => { const el = isEditableTarget(event.target); if (el && el !== selected) el.style.outline = "1px dashed #2563eb"; });
  document.addEventListener("mouseout", (event) => { const el = isEditableTarget(event.target); if (el && el !== selected) outline(el, false); });
  document.addEventListener("click", (event) => { const el = isEditableTarget(event.target); if (!el) return; event.preventDefault(); outline(selected, false); selected = el; outline(el, true); }, true);
  document.addEventListener("dblclick", (event) => {
    const el = isEditableTarget(event.target);
    if (el && el.tagName === "IMG") { event.preventDefault(); report(targetPayload(el, { type: "image" })); return; }
    if (!el || el.children.length > 0) return;
    event.preventDefault();
    const before = el.textContent;
    el.contentEditable = "true";
    el.focus();
    const done = (commit) => {
      el.contentEditable = "false";
      el.removeEventListener("blur", onBlur);
      el.removeEventListener("keydown", onKey);
      if (commit && el.textContent !== before) report(targetPayload(el, { type: "text", text: el.textContent }));
      else el.textContent = before;
    };
    const onBlur = () => done(true);
    const onKey = (key) => { if (key.key === "Enter") { key.preventDefault(); done(true); } if (key.key === "Escape") { key.preventDefault(); done(false); } };
    el.addEventListener("blur", onBlur);
    el.addEventListener("keydown", onKey);
  }, true);
  const handle = document.createElement("div");
  handle.setAttribute("data-orvlet-resize", "true");
  handle.style.cssText = "position:fixed;width:10px;height:10px;background:#2563eb;border:1px solid #fff;cursor:nwse-resize;z-index:2147483647;display:none";
  document.documentElement.appendChild(handle);
  const placeHandle = () => {
    if (!selected) { handle.style.display = "none"; return; }
    const box = selected.getBoundingClientRect();
    handle.style.display = "block";
    handle.style.left = (box.right - 5) + "px";
    handle.style.top = (box.bottom - 5) + "px";
  };
  const place = () => placeHandle();
  window.addEventListener("scroll", place, true);
  const shown = new MutationObserver(() => { if (selected && !selected.isConnected) { selected = null; placeHandle(); } });
  shown.observe(document.documentElement, { childList: true, subtree: true });
  const originOf = (el) => {
    const m = /translate\\((-?[0-9.]+)px,\\s*(-?[0-9.]+)px\\)/.exec(el.style.transform || "");
    return m ? [Number(m[1]), Number(m[2])] : [0, 0];
  };
  let gesture = null;
  let suppressClick = false;
  const begin = (kind, el, event) => {
    const box = el.getBoundingClientRect();
    gesture = { kind, el, x: event.clientX, y: event.clientY, origin: originOf(el), w: box.width, h: box.height, moved: false };
  };
  document.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || event.target === handle) {
      if (event.target === handle && selected && event.button === 0) { event.preventDefault(); begin("resize", selected, event); }
      return;
    }
    const el = isEditableTarget(event.target);
    if (!el || el.isContentEditable) return;
    outline(selected, false);
    selected = el;
    outline(el, true);
    placeHandle();
    begin("move", el, event);
  }, true);
  document.addEventListener("mousemove", (event) => {
    if (!gesture) return;
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    if (!gesture.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
    gesture.moved = true;
    if (gesture.kind === "move") gesture.el.style.transform = "translate(" + Math.round(gesture.origin[0] + dx) + "px, " + Math.round(gesture.origin[1] + dy) + "px)";
    else { gesture.el.style.width = Math.max(8, Math.round(gesture.w + dx)) + "px"; gesture.el.style.height = Math.max(8, Math.round(gesture.h + dy)) + "px"; }
    placeHandle();
  }, true);
  document.addEventListener("mouseup", () => {
    const done = gesture;
    gesture = null;
    if (!done || !done.moved) return;
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0);
    if (done.kind === "move") report(targetPayload(done.el, { type: "style", properties: { transform: done.el.style.transform } }));
    else report(targetPayload(done.el, { type: "style", properties: { width: done.el.style.width, height: done.el.style.height } }));
    placeHandle();
  }, true);
  document.addEventListener("click", (event) => { if (suppressClick) { event.preventDefault(); event.stopPropagation(); } }, true);
  document.addEventListener("keydown", (event) => {
    if ((event.key === "Delete" || event.key === "Backspace") && selected && document.activeElement === document.body) { event.preventDefault(); report(targetPayload(selected, { type: "delete" })); selected = null; }
  });
})()`;

export interface DesignEditTarget {
  id?: string;
  sourcePath?: HtmlSourcePath;
}

export type DesignEditMessage =
  | (DesignEditTarget & DesignMarkupEdit)
  | (DesignEditTarget & { type: "image" });

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/** The data URI for a chosen image file, or null when its extension is not png/jpg/gif/webp. */
export function designImageDataUri(path: string, dataBase64: string): string | null {
  const mime = IMAGE_MIME_BY_EXTENSION[path.slice(path.lastIndexOf(".") + 1).toLowerCase()];
  return mime ? `data:${mime};base64,${dataBase64}` : null;
}

function parseSourcePath(input: unknown): HtmlSourcePath | undefined {
  if (!input || typeof input !== "object") return undefined;
  const record = input as { steps?: unknown; id?: unknown; className?: unknown };
  if (!Array.isArray(record.steps) || record.steps.length === 0 || record.steps.length > MAX_SOURCE_PATH_DEPTH) {
    return undefined;
  }
  const steps: HtmlSourceStep[] = [];
  for (const raw of record.steps) {
    if (!raw || typeof raw !== "object") return undefined;
    const step = raw as { tag?: unknown; index?: unknown; siblings?: unknown };
    if (
      typeof step.tag !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9:_-]{0,63}$/u.test(step.tag) ||
      typeof step.index !== "number" ||
      !Number.isSafeInteger(step.index) ||
      step.index < 0 ||
      typeof step.siblings !== "number" ||
      !Number.isSafeInteger(step.siblings) ||
      step.siblings <= step.index
    ) {
      return undefined;
    }
    steps.push({ tag: step.tag.toLowerCase(), index: step.index, siblings: step.siblings });
  }
  const id =
    record.id === undefined ? undefined : record.id === null ? null : typeof record.id === "string" ? record.id : undefined;
  const className =
    record.className === undefined
      ? undefined
      : record.className === null
        ? null
        : typeof record.className === "string"
          ? record.className
          : undefined;
  if (record.id !== undefined && id === undefined) return undefined;
  if (record.className !== undefined && className === undefined) return undefined;
  return {
    steps,
    ...(id !== undefined ? { id } : {}),
    ...(className !== undefined ? { className } : {}),
  };
}

export function parseDesignEditMessage(message: string): DesignEditMessage | null {
  if (!message.startsWith(EDIT_PREFIX)) return null;
  try {
    const value = JSON.parse(message.slice(EDIT_PREFIX.length)) as {
      id?: unknown;
      sourcePath?: unknown;
      type?: unknown;
      text?: unknown;
      properties?: unknown;
    };
    const id = typeof value.id === "string" && value.id.length > 0 ? value.id : undefined;
    const sourcePath = parseSourcePath(value.sourcePath);
    if (!id && !sourcePath) return null;
    const target: DesignEditTarget = {
      ...(id ? { id } : {}),
      ...(sourcePath ? { sourcePath } : {}),
    };
    if (value.type === "image") return { ...target, type: "image" };
    if (value.type === "delete") return { ...target, type: "delete" };
    if (value.type === "style") {
      return { ...target, type: "style", properties: sanitizeDesignStyleProperties(value.properties) };
    }
    if (value.type === "text" && typeof value.text === "string" && value.text.length <= 20_000) {
      return { ...target, type: "text", text: value.text };
    }
  } catch {
    // Ignore unrelated or malformed console lines.
  }
  return null;
}

/**
 * Applies a direct edit to HTML source: uses the existing `[id]` editor when an element id is
 * available, and falls back to byte-exact structural-path editing (`htmlSourceEdit.ts`) for
 * ID-less elements with SHA-256 optimistic concurrency verification.
 */
export function applyDesignDirectEditToSource(
  source: string,
  target: DesignEditTarget,
  edit: DesignMarkupEdit,
  expectedSha256?: string,
): string {
  if (target.id) {
    return editDesignMarkupElement(source, target.id, edit);
  }
  if (!target.sourcePath) {
    throw new DesignMarkupEditError("That element could not be located.");
  }
  const options = expectedSha256 ? { expectedSha256 } : undefined;
  const result =
    edit.type === "delete"
      ? applyHtmlSourceEdit(source, { type: "delete", path: target.sourcePath }, options)
      : edit.type === "image-src"
        ? applyHtmlSourceEdit(
            source,
            { type: "image-src", path: target.sourcePath, src: validateDesignImageDataUri(edit.src) },
            options,
          )
        : edit.type === "style"
          ? applyHtmlSourceEdit(
              source,
              { type: "element", path: target.sourcePath, styles: sanitizeDesignStyleProperties(edit.properties) },
              options,
            )
          : applyHtmlSourceEdit(
              source,
              { type: "element", path: target.sourcePath, text: edit.text },
              options,
            );
  if (!result.ok) {
    throw new DesignMarkupEditError(result.message);
  }
  return result.content;
}

export function DesignEditToggle({ on, onChange }: { on: boolean; onChange: (next: boolean) => void }) {
  return (
    <Button
      size="xs"
      variant={on ? "default" : "outline"}
      aria-pressed={on}
      data-testid="design-edit-toggle"
      onClick={() => onChange(!on)}
    >
      <PencilIcon className="size-3.5" aria-hidden="true" /> {on ? "Editing" : "Edit"}
    </Button>
  );
}

/** Wires one prototype frame's guest to the file: injects the script while Edit is on and applies each reported edit. */
export function useDesignDirectEdit(
  tab: ArtifactSidePaneTab,
  path: string,
  webviewRef: { current: HTMLElement | null },
  enabled: boolean,
  mountUrl: string | undefined,
): void {
  const resolution = useWorkspaceServicesResolution(
    tab.workspacePath,
    tab.remoteSessionId ?? null,
    tab.workspaceIdentity ?? null,
  );
  const files = resolution.services.fileService;
  const artifacts = resolution.services.artifactService;
  const platform = usePlatform();
  const busy = useRef(false);
  const [, bump] = useState(0);
  useEffect(() => {
    const webview = webviewRef.current as (HTMLElement & { executeJavaScript?: (code: string) => Promise<unknown> }) | null;
    if (!enabled || !webview || !files) return;
    const inject = () => {
      try {
        void Promise.resolve(webview.executeJavaScript?.(DESIGN_EDIT_SCRIPT)).catch(() => undefined);
      } catch {
        // Not ready yet; dom-ready injects it.
      }
    };
    const onMessage = (event: Event) => {
      const edit = parseDesignEditMessage(String((event as Event & { message?: string }).message ?? ""));
      if (!edit || busy.current) return;
      busy.current = true;
      void (async () => {
        try {
          const request = { workspaceRoot: tab.workspacePath, path };
          let resolved: DesignMarkupEdit;
          if (edit.type === "image") {
            const chosen = platform.selectFile ? await platform.selectFile() : null;
            if (!chosen) return;
            const preview = await files.readMediaPreview({ path: chosen, maxBytes: DESIGN_IMAGE_MAX_BYTES + 1 });
            if (preview.totalBytes > DESIGN_IMAGE_MAX_BYTES) {
              throw new DesignMarkupEditError("That image is larger than 600 KB; choose a smaller one.");
            }
            const src = designImageDataUri(chosen, preview.dataBase64);
            if (!src) throw new DesignMarkupEditError("Only PNG, JPEG, GIF or WebP images can be placed on the canvas.");
            resolved = { type: "image-src", src };
          } else {
            resolved =
              edit.type === "text"
                ? { type: "text", text: edit.text }
                : edit.type === "style"
                  ? { type: "style", properties: edit.properties }
                  : { type: "delete" };
          }
          const draft = isDesignDraftPath(path) && /[\\/]design-drafts[\\/][a-f0-9]{24}[\\/]prototype-\d+\.html$/u.test(path)
            ? {
                taskId: tab.taskId,
                workspacePath: tab.workspacePath,
                ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
                path,
              }
            : null;
          if (draft && (!artifacts?.readDesignDraft || !artifacts.writeDesignDraft)) {
            throw new DesignMarkupEditError("This host cannot edit private drafts yet.");
          }
          const read = draft
            ? await artifacts!.readDesignDraft!(draft)
            : await files.readWorkspaceTextFile(request);
          if (read.status !== "ok") throw new DesignMarkupEditError("The prototype could not be read.");
          const content = applyDesignDirectEditToSource(
            read.content,
            { ...(edit.id ? { id: edit.id } : {}), ...(edit.sourcePath ? { sourcePath: edit.sourcePath } : {}) },
            resolved,
            read.version.sha256,
          );
          const update = { content, expectedSha256: read.version.sha256 };
          const written = draft
            ? await artifacts!.writeDesignDraft!({ ...draft, ...update })
            : await files.writeWorkspaceTextFile({ ...request, ...update });
          if (written.status !== "saved") {
            toast("The prototype changed while you were editing; try again.", { variant: "warning" });
          } else if (!draft) {
            void recordSharedDesignRevision(files, tab.workspacePath, path, "direct-edit");
          }
        } catch (error) {
          logger.warn("[design-edit] applying the edit failed", {
            error: error instanceof Error ? error.message : "unknown",
          });
          toast(error instanceof DesignMarkupEditError ? error.message : "The edit could not be saved.", {
            variant: "warning",
          });
        } finally {
          busy.current = false;
          bump((count) => count + 1);
        }
      })();
    };
    webview.addEventListener("dom-ready", inject);
    webview.addEventListener("console-message", onMessage);
    inject();
    return () => {
      webview.removeEventListener("dom-ready", inject);
      webview.removeEventListener("console-message", onMessage);
    };
  }, [enabled, files, artifacts, platform, mountUrl, path, tab.taskId, tab.workspacePath, tab.workspaceIdentity, webviewRef]);
}
