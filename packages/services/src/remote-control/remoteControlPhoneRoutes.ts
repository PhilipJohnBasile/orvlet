/**
 * Routes of the phone page beyond tasks (specs/remote-control.md): dictation (row 3157), the view-only
 * device stream (row 3162) and the opt-in workspace, schedule and settings pages (rows 3218-3220). The HTTP
 * listener authenticates the device and its base scope first; everything here is Electron-free so a test
 * can drive it with fakes.
 */
import { deviceScopes, hasScope, type EnvironmentScope } from "@orvlet/shared/peer-environments";
import type { MobileDeviceScreenCapture, MobileDeviceScreenCaptureRequest, MobileDeviceScreenList } from "@orvlet/shared/mobile-devices";
import { DICTATION_MAX_BYTES, type RemoteDictation } from "./remoteControlDictation.js";
import type { RemoteDeviceRecord } from "./remoteControlStore.js";

export interface PhoneRouteContext {
  method: string;
  /** The path after `/api/v1/`. */
  path: string;
  url: URL;
  device: RemoteDeviceRecord;
  signal: AbortSignal;
  readBody(maxBytes: number, contentTypes: readonly string[]): Promise<Buffer>;
  readJson(): Promise<unknown>;
}

export interface PhoneRouteReply {
  status: number;
  /** A string or JSON-able value is sent as JSON unless `contentType` is given. */
  body: string | Buffer | Record<string, unknown>;
  contentType?: string;
}

export interface PhoneRoutes {
  handle(context: PhoneRouteContext): Promise<PhoneRouteReply | null>;
  /** True when the page may ask for the microphone (dictation exists on this Mac). */
  microphoneForPage?(): boolean;
  /** Ends every device-stream session and shell; called when remote control stops. */
  closeAll?(): void;
  /** Ends what one device holds open (streams, shells), for revoke and when a page is switched off. */
  closeDevice?(deviceId: string): void;
}

/** The pages and answer grant a user turns on per device at the Mac (rows 3218-3220, 3203). All off by default. */
export interface PhoneAccess {
  workspace: boolean;
  schedules: boolean;
  settings: boolean;
  /** Plain-text answers to agent questions (row 3203); not a page, kept with the per-device switches. */
  answerQuestions: boolean;
}
export const NO_PHONE_ACCESS: PhoneAccess = { workspace: false, schedules: false, settings: false, answerQuestions: false };

export function devicePhoneAccess(device: Pick<RemoteDeviceRecord, "phoneAccess">): PhoneAccess {
  return { ...NO_PHONE_ACCESS, ...device.phoneAccess };
}

export const reply = (status: number, body: PhoneRouteReply["body"], contentType?: string): PhoneRouteReply => ({
  status,
  body,
  ...(contentType ? { contentType } : {}),
});
export const refuse = (status: number, message: string): PhoneRouteReply => reply(status, { error: message });

/** A handler for one opt-in page; `null` means the route is not its own. */
export type AdvancedHandler = (context: PhoneRouteContext) => Promise<PhoneRouteReply | null>;

/**
 * The gate every opt-in page passes: the device must hold the base scope AND the owner must have turned the
 * page on for this device at the Mac. A device without it sees the same 403 and the same phone page as before.
 */
export function gateAdvanced(device: RemoteDeviceRecord, page: keyof PhoneAccess, scopes: readonly EnvironmentScope[]): PhoneRouteReply | null {
  if (!devicePhoneAccess(device)[page]) return refuse(403, "The owner has not turned this on for this device on the Mac.");
  const granted = deviceScopes(device.scopes);
  const missing = scopes.find((scope) => !hasScope(granted, scope));
  if (missing) return refuse(403, `This device was not given the ${missing} permission.`);
  return null;
}

// ---------------------------------------------------------------------------------------------
// Device stream (row 3162)
// ---------------------------------------------------------------------------------------------

/** At most four frames a second leave the Mac, whatever the page asks for. */
export const STREAM_MIN_FRAME_INTERVAL_MS = 250;
/** A stream nobody asks a frame of for this long is closed. */
export const STREAM_IDLE_MS = 15_000;
const MAX_STREAMS_PER_DEVICE = 2;

type StreamFrame = { ok: true; mimeType: string; data: string; capturedAt: number } | { ok: false; message: string };

interface StreamSession {
  id: string;
  deviceId: string;
  kind: "devices" | "browser";
  capture(): Promise<StreamFrame>;
  lastRequestAt: number;
  frame: Extract<StreamFrame, { ok: true }> | null;
  /** Why the stream ended, shown to the phone (a tab that closed or moved to another owner). */
  ended: string | null;
  inFlight: Promise<void> | null;
}

/** A live browser tab on this Mac that a phone may pop out as picture-in-picture (row 3056). */
export interface PhoneBrowserTab {
  tabId: string;
  title: string;
}

export interface PhoneRoutesDeps {
  now(): number;
  newId(): string;
  dictation?: RemoteDictation;
  screens?: {
    list(): Promise<MobileDeviceScreenList>;
    capture(request: MobileDeviceScreenCaptureRequest): Promise<MobileDeviceScreenCapture>;
  };
  /** Live browser tabs (row 3056). `open` fixes the tab's owner; a later frame fails when the tab closed or changed owner. */
  browser?: {
    list(): Promise<PhoneBrowserTab[]>;
    open(tabId: string): Promise<{ ok: true; title: string; ownerKey: string } | { ok: false; message: string }>;
    capture(tabId: string, ownerKey: string): Promise<StreamFrame>;
  };
  advanced?: { workspace?: AdvancedHandler; schedules?: AdvancedHandler; settings?: AdvancedHandler };
  /** Shells and similar things the opt-in pages keep open; closed with the device or the listener. */
  advancedClosers?: { closeAll(): void; closeDevice(deviceId: string): void };
}

export function createPhoneRoutes(deps: PhoneRoutesDeps): PhoneRoutes {
  const streams = new Map<string, StreamSession>();

  const sweep = () => {
    const now = deps.now();
    for (const [id, stream] of streams) if (now - stream.lastRequestAt > STREAM_IDLE_MS) streams.delete(id);
  };

  /** Frame, close and view-only handling shared by device streams and browser-tab streams. */
  async function handleStreamResource(context: PhoneRouteContext, base: "phone/devices/streams" | "phone/browser/streams"): Promise<PhoneRouteReply | null> {
    const { path, method, device } = context;
    const match = new RegExp(`^${base}/([0-9a-f-]{8,64})(/frame)?$`, "u").exec(path);
    if (!match?.[1]) return null;
    const stream = streams.get(match[1]);
    if (!stream || stream.deviceId !== device.id || stream.kind !== (base.includes("browser") ? "browser" : "devices")) return refuse(404, "That stream is closed.");
    if (!match[2] && method === "DELETE") {
      streams.delete(stream.id);
      return reply(200, { ok: true });
    }
    // The stream is view only: the only other thing it answers is a frame. There is no input route.
    if (match[2] && method === "GET") {
      const now = deps.now();
      stream.lastRequestAt = now;
      const stale = !stream.frame || now - stream.frame.capturedAt >= STREAM_MIN_FRAME_INTERVAL_MS;
      if (stale && !stream.ended) {
        stream.inFlight ??= stream
          .capture()
          .then((captured) => {
            if (captured.ok) stream.frame = captured;
            else stream.ended = captured.message;
          })
          .finally(() => {
            stream.inFlight = null;
          });
        await stream.inFlight;
      }
      if (stream.ended) {
        streams.delete(stream.id);
        return refuse(410, stream.ended);
      }
      if (!streams.has(stream.id) || !stream.frame) return refuse(410, "The stream stopped. Open it again.");
      const frame = stream.frame;
      return reply(200, Buffer.from(frame.data, "base64"), frame.mimeType.startsWith("image/") ? frame.mimeType : "image/png");
    }
    return refuse(405, "A stream is view only.");
  }

  const openStream = (context: PhoneRouteContext, kind: StreamSession["kind"], capture: () => Promise<StreamFrame>, extra: Record<string, unknown>): PhoneRouteReply => {
    const mine = [...streams.values()].filter((stream) => stream.deviceId === context.device.id);
    if (mine.length >= MAX_STREAMS_PER_DEVICE) return refuse(429, "Close an open stream first.");
    const id = deps.newId();
    streams.set(id, { id, deviceId: context.device.id, kind, capture, lastRequestAt: deps.now(), frame: null, ended: null, inFlight: null });
    return reply(201, { streamId: id, viewOnly: true, maxFramesPerSecond: Math.floor(1000 / STREAM_MIN_FRAME_INTERVAL_MS), ...extra });
  };

  async function handleDevices(context: PhoneRouteContext): Promise<PhoneRouteReply | null> {
    const { path, method } = context;
    const screens = deps.screens;
    if (!screens) return refuse(404, "Simulators are not available on this Mac.");
    sweep();
    if (path === "phone/devices" && method === "GET") {
      const list = await screens.list();
      return reply(200, {
        supported: list.supported,
        notes: list.notes,
        devices: list.devices.map((entry) => ({ platform: entry.platform, id: entry.id, name: entry.name, available: entry.available, ...(entry.reason ? { reason: entry.reason } : {}) })),
      });
    }
    if (path === "phone/devices/streams" && method === "POST") {
      const body = (await context.readJson()) as { deviceId?: unknown; platform?: unknown };
      if (typeof body !== "object" || body === null || typeof body.deviceId !== "string" || (body.platform !== "ios" && body.platform !== "android")) {
        return refuse(400, "Choose a simulator or emulator.");
      }
      const list = await screens.list();
      const found = list.devices.find((entry) => entry.id === body.deviceId && entry.platform === body.platform);
      if (!found || !found.available) return refuse(404, "That device is not available on your Mac.");
      const request = { platform: found.platform, deviceId: found.id };
      return openStream(context, "devices", async () => {
        // A single failed screenshot (a device busy booting or waking) does not end the stream: try once more.
        let captured = await screens.capture(request);
        if (!captured.ok) {
          await new Promise((resolve) => setTimeout(resolve, 800));
          captured = await screens.capture(request);
        }
        return captured.ok ? captured : { ok: false, message: "The device stopped answering. Open the stream again." };
      }, {});
    }
    return handleStreamResource(context, "phone/devices/streams");
  }

  async function handleBrowser(context: PhoneRouteContext): Promise<PhoneRouteReply | null> {
    const { path, method } = context;
    const browser = deps.browser;
    if (!browser) return refuse(404, "Browser previews are not available on this Mac.");
    sweep();
    if (path === "phone/browser/tabs" && method === "GET") return reply(200, { tabs: await browser.list() });
    if (path === "phone/browser/streams" && method === "POST") {
      const body = (await context.readJson()) as { tabId?: unknown };
      if (typeof body !== "object" || body === null || typeof body.tabId !== "string" || body.tabId.length > 200) return refuse(400, "Choose a browser tab.");
      const opened = await browser.open(body.tabId);
      if (!opened.ok) return refuse(404, opened.message);
      const tabId = body.tabId;
      return openStream(context, "browser", () => browser.capture(tabId, opened.ownerKey), { title: opened.title });
    }
    return handleStreamResource(context, "phone/browser/streams");
  }

  return {
    microphoneForPage: () => deps.dictation !== undefined,
    closeAll: () => {
      streams.clear();
      deps.advancedClosers?.closeAll();
    },
    closeDevice: (deviceId) => {
      for (const [id, stream] of streams) if (stream.deviceId === deviceId) streams.delete(id);
      deps.advancedClosers?.closeDevice(deviceId);
    },
    async handle(context) {
      const { path, method } = context;
      if (path === "dictation") {
        const dictation = deps.dictation;
        if (!dictation) return refuse(404, "Dictation is not available on this Mac.");
        if (method === "GET") {
          const status = await dictation.status();
          return reply(200, { ...status });
        }
        if (method === "POST") {
          const granted = deviceScopes(context.device.scopes);
          if (!hasScope(granted, "orchestration:operate")) return refuse(403, "This device was not given the orchestration:operate permission.");
          const audio = await context.readBody(DICTATION_MAX_BYTES, ["audio/wav", "audio/x-wav"]);
          const result = await dictation.transcribe(context.device.id, audio, context.signal);
          if (!result.ok) return refuse(result.status, result.message);
          return reply(200, { text: result.text });
        }
        return refuse(405, "Method not allowed.");
      }
      if (path.startsWith("phone/devices")) return handleDevices(context);
      if (path.startsWith("phone/browser")) return handleBrowser(context);
      if (path.startsWith("phone/ws/") || path === "phone/ws") return deps.advanced?.workspace?.(context) ?? null;
      if (path.startsWith("phone/schedules")) return deps.advanced?.schedules?.(context) ?? null;
      if (path.startsWith("phone/settings") || path.startsWith("phone/diagnostics")) return deps.advanced?.settings?.(context) ?? null;
      return null;
    },
  };
}
