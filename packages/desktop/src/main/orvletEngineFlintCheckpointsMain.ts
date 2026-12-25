// Main wiring of the Flint prefill-checkpoint settings (row 2161): Settings reads the loaded Flint model's
// retained checkpoints and changes their caps; the engine owns the numbers.
import { ipcMain } from "electron";
import { PlatformChannels, orvletFlintCheckpointsUpdateSchema } from "@orvlet/shared";
import type { OrvletEngineFlintCheckpoints, OrvletFlintCheckpointsUpdate } from "@orvlet/shared";

export function registerFlintCheckpointsIpc(engine: {
  flintCheckpoints(update?: OrvletFlintCheckpointsUpdate): Promise<OrvletEngineFlintCheckpoints | null>;
}): void {
  ipcMain.handle(PlatformChannels.GetOrvletFlintCheckpoints, () => engine.flintCheckpoints());
  ipcMain.handle(PlatformChannels.SetOrvletFlintCheckpoints, (_event, update: unknown) =>
    engine.flintCheckpoints(orvletFlintCheckpointsUpdateSchema.parse(update)),
  );
}
