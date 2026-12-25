// IPC for the Weight-Space Programming workspace (ledger row 3016). The renderer sends a validated
// request; Main reads or writes the named local file and returns numbers, paths and the signed
// receipt. Only English messages cross IPC, never error class names or stack traces.

import { ipcMain } from "electron";
import {
  weightSpaceRequestSchema,
  type WeightSpaceResponse,
} from "@orvlet/shared/weight-space";
import { PlatformChannels } from "@orvlet/shared";
import { handleWeightSpaceRequest } from "./weightSpaceHandler.js";

export { handleWeightSpaceRequest };

export function registerWeightSpaceIpcHandlers(): void {
  ipcMain.handle(PlatformChannels.WeightSpace, async (_event, value: unknown): Promise<WeightSpaceResponse> => {
    try {
      const parsed = weightSpaceRequestSchema.safeParse(value);
      if (!parsed.success) return { ok: false, error: "Choose a local .safetensors or .npz file and a valid edit." };
      return await handleWeightSpaceRequest(parsed.data);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "The weight-space operation failed." };
    }
  });
}
