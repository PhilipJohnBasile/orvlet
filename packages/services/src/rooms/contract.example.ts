// Example use of the rooms contract: create a two-model room, run it and follow its snapshots.
import type { IRoomService, RoomConfig, RoomSnapshot } from "./contract.js";

export async function runTwoModelRoom(service: IRoomService, config: RoomConfig): Promise<RoomSnapshot> {
  const room = await service.createRoom({ config });
  const subscription = service.onDidChangeRoom((snapshot) => {
    if (snapshot.roomId === room.roomId && snapshot.run.status === "finished") subscription.dispose();
  });
  return await service.controlRoom({ roomId: room.roomId, action: "run" });
}
