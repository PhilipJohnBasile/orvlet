import {
  browserBackendDescriptorSchema,
  type BrowserBackendDescriptor,
} from "@orvlet/shared/browser-use/backend";
import { isUserChromeBrowserId } from "@orvlet/shared/browser-use/user-chrome";
import type { BrowserCommand } from "@orvlet/shared/browser-use/commands";

export function mayHaveSideEffects(command: BrowserCommand): boolean {
  if (command.method === "playwright" && command.action.name === "locator") {
    return [
      "click",
      "dblclick",
      "downloadMedia",
      "fill",
      "press",
      "selectOption",
      "setChecked",
    ].includes(command.action.operation);
  }
  return [
    "navigate",
    "back",
    "forward",
    "reload",
    "click",
    "fill",
    "type",
    "press",
    "cuaKeypress",
    "scroll",
    "cuaScroll",
    "domCuaScroll",
    "hover",
    "select",
    "check",
    "drag",
    "cuaDrag",
    "recordingStart",
    "recordingCancel",
    "handleDialog",
    "close",
    "finalize",
    "newTab",
  ].includes(command.method);
}

export function readDiscoveredBackends(value: unknown): BrowserBackendDescriptor[] {
  const browsers = (value as { browsers?: unknown } | undefined)?.browsers;
  if (!Array.isArray(browsers)) return [];
  return browsers.flatMap((candidate) => {
    const parsed = browserBackendDescriptorSchema.safeParse(candidate);
    return parsed.success && isUserChromeBrowserId(parsed.data.id) ? [parsed.data] : [];
  });
}
