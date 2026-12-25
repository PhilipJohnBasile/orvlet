/**
 * Moves a side-pane portal host between the source slot and a pop-out child while keeping the
 * pane's presentation (specs/side-pane-popout-v153-row-1390.md, "Scroll offsets across a move",
 * "Shadow-root styles" and "Media playback across a move"). Chromium discards an element's scroll
 * offset when the element is re-inserted, empties a moved shadow root's adopted stylesheets, and
 * pauses a removed media element and restarts its load in a new document, so a moved diff, file
 * or preview would otherwise lose its styles, return to its top or restart its media.
 */
import { EditorView } from "@codemirror/view";
import { snapshotShadowStyles } from "./sidePanePopoutShadowStyles.row1390.js";

const SHOW_ELEMENT = 0x1;
const HAVE_METADATA = 1;
/** Seconds a restored media position may differ before it is set again. */
const MEDIA_TIME_TOLERANCE = 0.25;

interface MediaPlayback {
  element: HTMLMediaElement;
  source: string;
  currentTime: number;
  paused: boolean;
  playbackRate: number;
  volume: number;
  muted: boolean;
}

function collectMediaPlayback(host: Element): MediaPlayback[] {
  const playback: MediaPlayback[] = [];
  for (const element of Array.from(host.querySelectorAll<HTMLMediaElement>("video, audio"))) {
    // Media that never loaded has no position or playback to keep.
    if (element.readyState < HAVE_METADATA && element.paused) continue;
    playback.push({
      element,
      source: element.currentSrc,
      currentTime: element.currentTime,
      paused: element.paused,
      playbackRate: element.playbackRate,
      volume: element.volume,
      muted: element.muted,
    });
  }
  return playback;
}

function applyMediaPlayback(state: MediaPlayback): void {
  const { element } = state;
  element.volume = state.volume;
  element.muted = state.muted;
  element.playbackRate = state.playbackRate;
  if (Math.abs(element.currentTime - state.currentTime) > MEDIA_TIME_TOLERANCE) {
    try {
      element.currentTime = state.currentTime;
    } catch {
      // A position the reloaded media cannot seek to leaves it where it is.
    }
  }
  if (!state.paused && element.paused) {
    // An autoplay refusal leaves the media paused at its position.
    void Promise.resolve(element.play()).catch(() => undefined);
  }
}

function restoreMediaPlayback(playback: readonly MediaPlayback[]): void {
  for (const state of playback) {
    const { element } = state;
    if (!element.isConnected) continue;
    if (element.readyState >= HAVE_METADATA && element.currentSrc === state.source) {
      applyMediaPlayback(state);
      continue;
    }
    // The load restarted in the new document: restore once the same source has metadata again.
    element.addEventListener(
      "loadedmetadata",
      () => {
        if (element.isConnected && element.currentSrc === state.source) applyMediaPlayback(state);
      },
      { once: true },
    );
  }
}

/** Milliseconds after a move during which a file editor's scroll offset is held. */
const EDITOR_SCROLL_SETTLE_MS = [0, 120, 300, 600] as const;
/** When the settling window's input listeners are removed (after its last check). */
const EDITOR_SCROLL_SETTLE_END_MS = 650;

/**
 * CodeMirror editors in the host. An editor keeps its window listeners of the document it was created
 * in, so a moved editor is told its new root (`EditorView.setRoot`, the documented call for moving
 * an editor's DOM to another window). Its own measuring re-anchors the scroll position in the first
 * frames in the new window, so its scroll container's offset is held for a short settling window
 * (see `settleEditorScroll`).
 */
function collectEditors(host: Element): EditorView[] {
  const editors: EditorView[] = [];
  for (const element of Array.from(host.querySelectorAll<HTMLElement>(".cm-editor"))) {
    const view = EditorView.findFromDOM(element);
    if (view) editors.push(view);
  }
  return editors;
}

function rerootEditors(editors: readonly EditorView[], document: Document): void {
  for (const view of editors) {
    if (!view.dom.isConnected || view.dom.ownerDocument !== document) continue;
    try {
      view.setRoot(document);
    } catch {
      // A destroyed editor keeps whatever state it has.
    }
  }
}

/** The recorded offset, limited to what the element can scroll to now. */
function clampedTop(element: Element, top: number): number {
  return Math.max(0, Math.min(top, element.scrollHeight - element.clientHeight));
}

/**
 * Holds editor scroll offsets for the settling window after a move: on each check the recorded
 * offset (clamped) is applied again, until the user scrolls, clicks or types in the destination
 * window, the host moves again or the window ends.
 */
function settleEditorScroll(
  offsets: readonly ScrollOffset[],
  host: HTMLElement,
  destination: HTMLElement,
): void {
  const view = destination.ownerDocument.defaultView;
  if (offsets.length === 0 || !view || typeof view.setTimeout !== "function") return;
  let userActed = false;
  const onUser = () => {
    userActed = true;
  };
  const events = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
  for (const type of events) view.addEventListener(type, onUser, { capture: true, passive: true });
  const apply = () => {
    if (userActed || host.parentElement !== destination) return;
    for (const { element, top } of offsets) {
      if (!element.isConnected) continue;
      const target = clampedTop(element, top);
      if (Math.abs(element.scrollTop - target) > 1) element.scrollTop = target;
    }
  };
  for (const delay of EDITOR_SCROLL_SETTLE_MS) view.setTimeout(apply, delay);
  view.setTimeout(() => {
    for (const type of events) view.removeEventListener(type, onUser, { capture: true });
  }, EDITOR_SCROLL_SETTLE_END_MS);
}

interface ScrollOffset {
  element: Element;
  top: number;
  left: number;
  /** The offsets the immediate restore left (possibly clamped by not-yet-final layout). */
  appliedTop?: number;
  appliedLeft?: number;
}

function collectScrollOffsets(root: Element | ShadowRoot, offsets: ScrollOffset[]): void {
  const document = root.ownerDocument;
  if (!document) return;
  const visit = (element: Element) => {
    if (element.scrollTop !== 0 || element.scrollLeft !== 0) {
      offsets.push({ element, top: element.scrollTop, left: element.scrollLeft });
    }
    // Open shadow roots (for example the diff renderer) hold their own scroll containers.
    if (element.shadowRoot) collectScrollOffsets(element.shadowRoot, offsets);
  };
  if ("tagName" in root) visit(root);
  const walker = document.createTreeWalker(root, SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) visit(node as Element);
}

function restoreScrollOffsets(offsets: ScrollOffset[]): void {
  for (const offset of offsets) {
    const { element, top, left } = offset;
    if (!element.isConnected) continue;
    if (element.scrollTop !== top) element.scrollTop = top;
    if (element.scrollLeft !== left) element.scrollLeft = left;
    offset.appliedTop = element.scrollTop;
    offset.appliedLeft = element.scrollLeft;
  }
}

/** Retries only offsets nothing else has changed since the immediate restore. */
function retryScrollOffsets(offsets: readonly ScrollOffset[]): void {
  for (const { element, top, left, appliedTop, appliedLeft } of offsets) {
    if (!element.isConnected) continue;
    if (element.scrollTop === appliedTop && appliedTop !== top) element.scrollTop = top;
    if (element.scrollLeft === appliedLeft && appliedLeft !== left) element.scrollLeft = left;
  }
}

/**
 * Appends `host` to `destination`, re-applies its shadow roots' adopted stylesheets in the new
 * document, restores the position and play state of its loaded media, then restores every non-zero
 * scroll offset inside it: once immediately and once on the destination window's next frame,
 * after late layout or styles.
 */
export function moveSidePaneHost(host: HTMLElement, destination: HTMLElement): void {
  const offsets: ScrollOffset[] = [];
  collectScrollOffsets(host, offsets);
  const shadowStyles = snapshotShadowStyles(host);
  const media = collectMediaPlayback(host);
  const editors = collectEditors(host);
  const editorScrollers = new Set<Element>(editors.map((view) => view.scrollDOM));
  const editorOffsets = offsets.filter(({ element }) => editorScrollers.has(element));
  const elementOffsets = offsets.filter(({ element }) => !editorScrollers.has(element));
  destination.append(host);
  // Styles first: scroll offsets depend on the laid-out size of the styled content.
  shadowStyles.restore();
  restoreMediaPlayback(media);
  rerootEditors(editors, destination.ownerDocument);
  restoreScrollOffsets(offsets);
  settleEditorScroll(editorOffsets, host, destination);
  if (elementOffsets.length === 0) return;
  const view = destination.ownerDocument.defaultView;
  if (!view || typeof view.requestAnimationFrame !== "function") return;
  view.requestAnimationFrame(() => {
    // A later move owns the host now; its own restore applies. A user or pane scroll since the
    // immediate restore wins over the recorded offset.
    if (host.parentElement === destination) retryScrollOffsets(elementOffsets);
  });
}
