// Plugin changes and open plugin surfaces (specs/plugin-surfaces.md, "Lifecycle"). Settings fires the
// window event after a successful plugin change; open plugin tabs and the shared surface listing read
// the Host's listing again. Pure apart from the window event.
import {
  PLUGIN_SURFACE_CAPABILITIES,
  parseGrantedPluginSurfaceCapabilities,
  type PluginSurfaceCapability,
  type PluginSurfaceEntry,
  type PluginSurfaceKind,
} from "@orvlet/shared/plugin-surfaces";

export const PLUGIN_SURFACES_CHANGED_EVENT = "orvlet:plugin-surfaces-changed";
export const PLUGIN_NOT_ENABLED_TEXT = "This plugin is not enabled.";
export const PLUGIN_SURFACE_GONE_TEXT = "This plugin no longer offers this surface.";
/** An open tab asks again on window focus at most this often. */
export const PLUGIN_SURFACE_FOCUS_RECHECK_MS = 5_000;

/**
 * How many plugin changes this window has made. It moves even while no plugin listing is mounted
 * (for example while the plugin store replaces the task view), so a listing mounted later never
 * reuses one read before the change.
 */
let pluginSurfacesChangeVersion = 0;

export function getPluginSurfacesChangeVersion(): number {
  return pluginSurfacesChangeVersion;
}

/** Tells open plugin tabs and listings that the plugins of this window may have changed. */
export function notifyPluginSurfacesChanged(): void {
  pluginSurfacesChangeVersion += 1;
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(PLUGIN_SURFACES_CHANGED_EVENT));
}

export function addPluginSurfacesChangedListener(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(PLUGIN_SURFACES_CHANGED_EVENT, listener);
  return () => window.removeEventListener(PLUGIN_SURFACES_CHANGED_EVENT, listener);
}

export type PluginSurfaceAvailability =
  | { status: "available"; capabilities: PluginSurfaceCapability[] }
  | { status: "unavailable"; message: string };

/** Whether an open surface is still offered, from a fresh listing of the workspace's surfaces. */
export function pluginSurfaceAvailability(
  surfaces: readonly PluginSurfaceEntry[],
  target: { pluginId: string; surfaceKind: PluginSurfaceKind; surfaceId: string },
): PluginSurfaceAvailability {
  const ofPlugin = surfaces.filter((surface) => surface.pluginId === target.pluginId);
  if (ofPlugin.length === 0) return { status: "unavailable", message: PLUGIN_NOT_ENABLED_TEXT };
  const entry = ofPlugin.find((surface) => surface.kind === target.surfaceKind && surface.id === target.surfaceId);
  if (!entry) return { status: "unavailable", message: PLUGIN_SURFACE_GONE_TEXT };
  if (entry.error) return { status: "unavailable", message: entry.error };
  return { status: "available", capabilities: parseGrantedPluginSurfaceCapabilities(entry.capabilities) };
}

/** What an open tab does after a fresh listing. */
export type PluginSurfaceRecheckAction =
  | { kind: "keep" }
  | { kind: "close"; message: string }
  | { kind: "reload" };

/** The page of an open tab: loading, running with the capabilities it was loaded with, or stopped
 * (its load failed or it was closed because the surface was unavailable). */
export type PluginSurfacePageState =
  | { state: "loading" }
  | { state: "running"; capabilities: readonly PluginSurfaceCapability[] }
  | { state: "stopped" };

export function decidePluginSurfaceRecheck(
  availability: PluginSurfaceAvailability,
  page: PluginSurfacePageState,
): PluginSurfaceRecheckAction {
  if (availability.status === "unavailable") return { kind: "close", message: availability.message };
  if (page.state === "stopped") return { kind: "reload" };
  if (page.state === "loading") return { kind: "keep" };
  const same = PLUGIN_SURFACE_CAPABILITIES.every(
    (capability) => page.capabilities.includes(capability) === availability.capabilities.includes(capability),
  );
  return same ? { kind: "keep" } : { kind: "reload" };
}
