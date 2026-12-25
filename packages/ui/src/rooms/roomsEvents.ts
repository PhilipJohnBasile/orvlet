// Rooms (specs/model-rooms.md, "Interface"): "New room" requests from the New task menu, the View
// menu, the command palette and the chat side pane's Debate room action (which asks for the debate
// preset), and "open this room" requests from the Agent Office (specs/agent-office.md). A request
// made before the Rooms view is shown waits until the view mounts and consumes it.
import type { RoomPresetId } from "@orvlet/shared/model-rooms";

type Listener = () => void;

let pendingNewRoomPreset: RoomPresetId | null = null;
let pendingOpenRoomId: string | null = null;
const listeners = new Set<Listener>();

export function requestNewRoom(options?: { preset?: RoomPresetId }): void {
  pendingNewRoomPreset = options?.preset ?? "blank";
  for (const listener of listeners) listener();
}

/** Returns the waiting New room request's preset (once), or null when none is waiting. */
export function consumeNewRoomRequest(): RoomPresetId | null {
  const pending = pendingNewRoomPreset;
  pendingNewRoomPreset = null;
  return pending;
}

/** Asks the Rooms view to select `roomId` when it is shown (the latest request wins). */
export function requestOpenRoom(roomId: string): void {
  if (!roomId) return;
  pendingOpenRoomId = roomId;
  for (const listener of listeners) listener();
}

/** Returns the waiting open-room id (once), or null. */
export function consumeOpenRoomRequest(): string | null {
  const pending = pendingOpenRoomId;
  pendingOpenRoomId = null;
  return pending;
}

export function addNewRoomListener(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
