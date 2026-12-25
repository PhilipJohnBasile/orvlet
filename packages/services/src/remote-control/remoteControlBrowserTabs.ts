// `/api/v1/browser/...` (specs/environment-browser-tabs.md, row 3028): the host's browser tabs for a paired device.
// Tabs belong to this Mac, so every device lists the same ones; typing needs a control lease the device takes first;
// a device with only the read permission watches (frames) and never controls.
import type { EnvironmentBrowserTabs, TabRefusal } from "@orvlet/shared/environment-browser-tabs";
import type { PinnedChromeState } from "./ports.js";
import type { RemoteBrowserChannel } from "./remoteControlBrowserChannel.js";

export interface BrowserTabsBackend {
  tabs: EnvironmentBrowserTabs;
  /** Clipboard, picker, download and popup events for the controlling device (row 3055). */
  browser?: RemoteBrowserChannel;
  chromeState(): Promise<PinnedChromeState>;
  /** Notes that the device just made a request, so its control lease ends when it goes quiet. */
  seen(deviceId: string): void;
}

const REFUSAL_STATUS: Record<TabRefusal, [number, string]> = {
  "no-such-tab": [404, "That tab is not open on this Mac."],
  "no-such-device": [401, "This device is not connected."],
  "read-only": [403, "This device can watch but not control."],
  "held-by-other": [409, "Another device is controlling this tab."],
  "not-controller": [409, "Take control of this tab first."],
  "unsafe-url": [400, "Only http and https addresses can be opened."],
};

export interface BrowserTabsRouteInput {
  backend: BrowserTabsBackend;
  device: { id: string };
  canRead: boolean;
  canOperate: boolean;
  method: string;
  path: string;
  readBody(): Promise<unknown>;
  fail(status: number, message: string): never;
  json(status: number, body: unknown): void;
  png(bytes: Uint8Array): void;
}

export async function handleBrowserTabsRoute(input: BrowserTabsRouteInput): Promise<boolean> {
  const { backend, device, method, path } = input;
  if (!path.startsWith("browser/")) return false;
  if (!input.canRead) input.fail(403, "This device was not given the orchestration:read permission.");
  backend.seen(device.id);
  backend.tabs.connect(device.id, { readOnly: !input.canOperate });
  const refuse = (result: object): void => {
    if ("refused" in result) {
      const [status, message] = REFUSAL_STATUS[(result as { refused: TabRefusal }).refused];
      input.fail(status, message);
    }
  };
  const operate = () => {
    if (!input.canOperate) input.fail(403, "This device was not given the orchestration:operate permission.");
  };
  if (path === "browser/tabs" && method === "GET") {
    input.json(200, { tabs: backend.tabs.list(), chrome: await backend.chromeState() });
    return true;
  }
  if (path === "browser/tabs" && method === "POST") {
    operate();
    const body = (await input.readBody()) as { url?: unknown };
    if (typeof body !== "object" || body === null || typeof body.url !== "string" || body.url.length > 2048) input.fail(400, "Give the address to open.");
    const opened = await backend.tabs.open(body.url, "user").catch(() => input.fail(502, "The browser on this Mac could not open that address."));
    refuse(opened);
    input.json(201, opened);
    return true;
  }
  const closeMatch = /^browser\/tabs\/([0-9a-f-]{36})$/u.exec(path);
  if (closeMatch?.[1] && method === "DELETE") {
    operate();
    await backend.tabs.close(closeMatch[1]);
    input.json(200, { ok: true });
    return true;
  }
  const match = /^browser\/tabs\/([0-9a-f-]{36})\/(control|frame|input)$/u.exec(path);
  if (!match?.[1]) input.fail(404, "Unknown browser route.");
  const tabId = match[1];
  const action = match[2];
  if (action === "frame" && method === "GET") {
    const frame = await backend.tabs.frame(device.id, tabId).catch(() => input.fail(502, "The browser on this Mac could not capture that tab."));
    if (!(frame instanceof Uint8Array)) refuse(frame);
    else input.png(frame);
    return true;
  }
  if (action === "control" && method === "POST") {
    operate();
    const body = (await input.readBody()) as { action?: unknown };
    if (typeof body !== "object" || body === null || (body.action !== "take" && body.action !== "release")) input.fail(400, "Choose take or release.");
    const result = body.action === "take" ? backend.tabs.takeControl(device.id, tabId) : backend.tabs.releaseControl(device.id, tabId);
    refuse(result);
    input.json(200, { ok: true });
    return true;
  }
  if (action === "input" && method === "POST") {
    operate();
    const body = (await input.readBody()) as { kind?: unknown; text?: unknown; x?: unknown; y?: unknown };
    const event =
      typeof body === "object" && body !== null && body.kind === "text" && typeof body.text === "string" && body.text.length <= 4096
        ? ({ kind: "text", text: body.text } as const)
        : typeof body === "object" && body !== null && body.kind === "click" && typeof body.x === "number" && typeof body.y === "number"
          ? ({ kind: "click", x: body.x, y: body.y } as const)
          : undefined;
    if (!event) input.fail(400, "Send text or a click position.");
    const result = await backend.tabs.input(device.id, tabId, event).catch(() => input.fail(502, "The browser on this Mac could not do that."));
    refuse(result);
    input.json(200, { ok: true });
    return true;
  }
  input.fail(405, "Method not allowed.");
}
