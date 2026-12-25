// IPC for the device screen pane (specs/device-tools.md "Device screen pane"). Kept apart from
// mobileDeviceScreens.ts so that module stays free of Electron imports and can be tested in Node.
import { app, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import type { MobileDeviceScreenCaptureRequest } from "@orvlet/shared/mobile-devices";
import type { MobileDeviceScreens } from "./mobileDeviceScreens.js";

function isCaptureRequest(value: unknown): value is MobileDeviceScreenCaptureRequest {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (record.platform === "ios" || record.platform === "android") && typeof record.deviceId === "string";
}

function streamIdFrom(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const streamId = (value as Record<string, unknown>).streamId;
  return typeof streamId === "string" ? streamId.toLowerCase() : undefined;
}

export function registerMobileDeviceScreenIpcHandlers(screens: MobileDeviceScreens): void {
  const ownerStreams = new Map<number, Set<string>>();
  const ownerDestroyListeners = new Set<number>();

  const stopOwnedStreams = async (ownerId: number): Promise<void> => {
    const streamIds = ownerStreams.get(ownerId);
    ownerStreams.delete(ownerId);
    if (!streamIds) return;
    await Promise.all([...streamIds].map((streamId) => screens.stopStream(streamId, ownerId)));
  };

  const addOwnedStream = (ownerId: number, streamId: string): void => {
    const streams = ownerStreams.get(ownerId) ?? new Set<string>();
    streams.add(streamId);
    ownerStreams.set(ownerId, streams);
  };

  ipcMain.handle(PlatformChannels.ListMobileDeviceScreens, () => screens.list());
  ipcMain.handle(PlatformChannels.CaptureMobileDeviceScreen, (_event, request: unknown) => {
    if (!isCaptureRequest(request)) throw new Error("Invalid device screen request.");
    return screens.capture(request);
  });
  // A stream belongs to the requesting renderer. Its events never broadcast to other windows.
  ipcMain.handle(PlatformChannels.StartMobileDeviceScreenStream, async (event, request: unknown) => {
    const ownerId = event.sender.id;
    if (!ownerDestroyListeners.has(ownerId)) {
      ownerDestroyListeners.add(ownerId);
      event.sender.once("destroyed", () => {
        ownerDestroyListeners.delete(ownerId);
        void stopOwnedStreams(ownerId);
      });
    }
    const result = await screens.startStream(request, ownerId, (streamEvent) => {
      if (event.sender.isDestroyed()) {
        const streamId = streamIdFrom(request);
        if (streamId) void screens.stopStream(streamId, ownerId);
        return;
      }
      event.sender.send(PlatformChannels.MobileDeviceScreenStreamEvent, streamEvent);
      if (streamEvent.type === "error") ownerStreams.get(ownerId)?.delete(streamEvent.streamId);
    });
    const streamId = streamIdFrom(request);
    if (result.ok && streamId) {
      if (event.sender.isDestroyed()) {
        await screens.stopStream(streamId, ownerId);
      } else {
        addOwnedStream(ownerId, streamId);
      }
    }
    return result;
  });
  ipcMain.handle(PlatformChannels.StopMobileDeviceScreenStream, async (event, value: unknown) => {
    const streamId = streamIdFrom(value);
    if (!streamId) return;
    await screens.stopStream(streamId, event.sender.id);
    ownerStreams.get(event.sender.id)?.delete(streamId);
  });
  // Input validation and per-device ordering live inside the service; iOS ownership is checked
  // against event.sender.id before the helper receives any pointer event.
  ipcMain.handle(PlatformChannels.SendMobileDeviceScreenInput, (event, request: unknown) =>
    screens.sendInput(request, event.sender.id),
  );

  let waitingForStreamShutdown = false;
  app.on("before-quit", (event) => {
    if (waitingForStreamShutdown) return;
    event.preventDefault();
    waitingForStreamShutdown = true;
    void screens.dispose().catch(() => undefined).finally(() => app.quit());
  });
}
