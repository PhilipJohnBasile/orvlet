// Live MCP App instances shown inline in the chat or in the side panel (specs/mcp-apps.md, "Inline
// in the chat and in the panel, one live page", row 1621). One instance per side-pane tab; its page is
// rendered once by the window's app layer and only placed over a slot, so moving between the chat and
// the panel never moves the <webview> in the DOM (which would reload the page).
import { useSyncExternalStore } from "react";
import type { ArtifactSidePaneTab, McpAppArtifactTarget } from "./artifactSidePaneTab.js";

export type McpAppPlacement = "panel" | "inline" | "pip";
export const MCP_APP_INLINE_SLOT_HEIGHT_PX = 420;

export interface McpAppLiveInstance {
  /** The side-pane tab id: one live instance per tab. */
  key: string;
  tab: ArtifactSidePaneTab;
  target: McpAppArtifactTarget;
  placement: McpAppPlacement;
}

interface Snapshot {
  instances: readonly McpAppLiveInstance[];
}

type SlotKind = "panel" | "inline";
type SlotElements = { panel?: HTMLElement; inline?: HTMLElement };

let snapshot: Snapshot = { instances: [] };
const slots = new Map<string, SlotElements>();
const listeners = new Set<() => void>();
const slotListeners = new Set<() => void>();
const retains = new Map<string, number>();
const returnTo = new Map<string, "panel" | "inline">();

function emit(next: readonly McpAppLiveInstance[]) {
  snapshot = { instances: next };
  for (const listener of listeners) listener();
}

function emitSlots() {
  for (const listener of slotListeners) listener();
}

/** Same server, resource and tool call: the tool row an inline instance belongs under. */
export function mcpAppInstanceMatchesToolCall(
  instance: McpAppLiveInstance,
  call: { toolCallId: string; serverName: string; resourceUri: string },
): boolean {
  return (
    instance.target.toolCallId === call.toolCallId &&
    instance.target.serverName === call.serverName &&
    instance.target.resourceUri === call.resourceUri
  );
}

export const mcpAppLiveLayer = {
  getSnapshot: (): Snapshot => snapshot,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  subscribeSlots(listener: () => void): () => void {
    slotListeners.add(listener);
    return () => slotListeners.delete(listener);
  },
  /** The panel view holds the instance while its tab is mounted (re-mounts keep the same instance). */
  retain(tab: ArtifactSidePaneTab, target: McpAppArtifactTarget): void {
    retains.set(tab.id, (retains.get(tab.id) ?? 0) + 1);
    if (snapshot.instances.some((instance) => instance.key === tab.id)) {
      mcpAppLiveLayer.update(tab, target);
      return;
    }
    emit([...snapshot.instances, { key: tab.id, tab, target, placement: "panel" }]);
  },
  /** The tab's facts changed (for example the session id was filled in); the page is not re-mounted here. */
  update(tab: ArtifactSidePaneTab, target: McpAppArtifactTarget): void {
    const existing = snapshot.instances.find((instance) => instance.key === tab.id);
    if (!existing || (existing.tab === tab && existing.target === target)) return;
    emit(snapshot.instances.map((instance) => (instance.key === tab.id ? { ...instance, tab, target } : instance)));
  },
  /** The tab's panel view unmounted: the instance ends unless the view mounts again in the same task. */
  release(key: string): void {
    const count = (retains.get(key) ?? 0) - 1;
    if (count > 0) {
      retains.set(key, count);
      return;
    }
    retains.delete(key);
    // A same-tick re-mount (a parent re-keying, strict effects) keeps the page.
    queueMicrotask(() => {
      if (retains.has(key)) return;
      slots.delete(key);
      returnTo.delete(key);
      emit(snapshot.instances.filter((instance) => instance.key !== key));
    });
  },
  setPlacement(key: string, placement: McpAppPlacement): void {
    if (!snapshot.instances.some((instance) => instance.key === key && instance.placement !== placement)) return;
    emit(snapshot.instances.map((instance) => (instance.key === key ? { ...instance, placement } : instance)));
  },
  /** A slot element mounted (or unmounted with null). */
  registerSlot(key: string, kind: SlotKind, element: HTMLElement | null): void {
    const current = slots.get(key) ?? {};
    if (element) current[kind] = element;
    else delete current[kind];
    if (current.panel || current.inline) slots.set(key, current);
    else slots.delete(key);
    emitSlots();
  },
  slotFor(key: string, kind: SlotKind): HTMLElement | null {
    return slots.get(key)?.[kind] ?? null;
  },
  /** The placement an instance returns to from the floating panel (never pip itself). */
  returnPlacement(key: string): "panel" | "inline" {
    return returnTo.get(key) ?? "panel";
  },
  /** Row 1961: the floating panel is shown (remembering where the page came from) or returned. */
  setPip(key: string, on: boolean): void {
    const instance = snapshot.instances.find((item) => item.key === key);
    if (!instance) return;
    if (on) {
      if (instance.placement === "pip") return;
      returnTo.set(key, instance.placement);
      mcpAppLiveLayer.setPlacement(key, "pip");
    } else if (instance.placement === "pip") {
      mcpAppLiveLayer.setPlacement(key, returnTo.get(key) ?? "panel");
    }
  },
  /** Close the floating panel: the page stays in the task's side panel. */
  closePip(key: string): void {
    returnTo.set(key, "panel");
    mcpAppLiveLayer.setPip(key, false);
  },
  /** Test seam: forget everything. */
  reset(): void {
    slots.clear();
    retains.clear();
    returnTo.clear();
    emit([]);
  },
};

export function useMcpAppLiveInstances(): readonly McpAppLiveInstance[] {
  return useSyncExternalStore(mcpAppLiveLayer.subscribe, () => mcpAppLiveLayer.getSnapshot().instances, () => mcpAppLiveLayer.getSnapshot().instances);
}

export const MCP_APP_PIP_WIDTH_PX = 360;
export const MCP_APP_PIP_HEIGHT_PX = 260;
export const MCP_APP_PIP_MARGIN_PX = 16;

/** The floating panel's rectangle: bottom-right corner of the window, never larger than it. */
export function pipBounds(view: Pick<Window, "innerWidth" | "innerHeight">): { top: number; left: number; width: number; height: number } {
  const width = Math.min(MCP_APP_PIP_WIDTH_PX, Math.max(view.innerWidth - 2 * MCP_APP_PIP_MARGIN_PX, 0));
  const height = Math.min(MCP_APP_PIP_HEIGHT_PX, Math.max(view.innerHeight - 2 * MCP_APP_PIP_MARGIN_PX, 0));
  return { width, height, left: view.innerWidth - width - MCP_APP_PIP_MARGIN_PX, top: view.innerHeight - height - MCP_APP_PIP_MARGIN_PX };
}

export interface SlotGeometry {
  visible: boolean;
  top: number;
  left: number;
  width: number;
  height: number;
  /** Insets (px) that clip the frame to the slot's visible area. */
  clip: { top: number; right: number; bottom: number; left: number };
}

const HIDDEN: SlotGeometry = { visible: false, top: 0, left: 0, width: 0, height: 0, clip: { top: 0, right: 0, bottom: 0, left: 0 } };

function clipsContent(style: CSSStyleDeclaration): boolean {
  return [style.overflow, style.overflowX, style.overflowY].some((value) => value === "hidden" || value === "auto" || value === "scroll" || value === "clip");
}

/**
 * Where the frame goes for a slot: the slot's rectangle, clipped to every clipping ancestor and the
 * viewport; hidden when the slot is not rendered, not visible (display/visibility), or inside an
 * inert (collapsed) region.
 */
export function measureSlot(element: HTMLElement | null, view: Pick<Window, "innerWidth" | "innerHeight" | "getComputedStyle"> = window): SlotGeometry {
  if (!element || !element.isConnected) return HIDDEN;
  if (element.closest("[inert]")) return HIDDEN;
  const checkVisibility = (element as HTMLElement & { checkVisibility?: (options?: Record<string, boolean>) => boolean }).checkVisibility;
  if (typeof checkVisibility === "function" && !checkVisibility.call(element, { checkVisibilityCSS: true })) return HIDDEN;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return HIDDEN;
  let top = Math.max(rect.top, 0);
  let left = Math.max(rect.left, 0);
  let right = Math.min(rect.right, view.innerWidth);
  let bottom = Math.min(rect.bottom, view.innerHeight);
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    if (!clipsContent(view.getComputedStyle(parent))) continue;
    const box = parent.getBoundingClientRect();
    top = Math.max(top, box.top);
    left = Math.max(left, box.left);
    right = Math.min(right, box.right);
    bottom = Math.min(bottom, box.bottom);
  }
  if (right - left < 1 || bottom - top < 1) return HIDDEN;
  return {
    visible: true,
    top: rect.top,
    left: rect.left,
    width: rect.width,
    height: rect.height,
    clip: { top: top - rect.top, right: rect.right - right, bottom: rect.bottom - bottom, left: left - rect.left },
  };
}
