// Row 1633: renderer commands for tensor-parallel serving. Requests hold paths, a prompt and a
// token count only; the answer and the access key never cross IPC except the answer to the
// person's own prompt.
import { ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { tensorParallelConfigSchema, tensorParallelPromptRequestSchema } from "@orvlet/shared/tensor-parallel";
import type { TensorParallelServe } from "./tensorParallelServe.js";

export function registerTensorParallelIpcHandlers(serve: TensorParallelServe): void {
  // Only the English message crosses IPC, not the error class name.
  const plain = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : "The tensor-parallel operation could not be completed.");
    }
  };
  const config = (value: unknown) => {
    const parsed = tensorParallelConfigSchema.safeParse(value);
    if (!parsed.success) throw new Error("Choose the group file, pairing secret file and model folder.");
    return parsed.data;
  };
  ipcMain.handle(PlatformChannels.GetTensorParallelState, async () => serve.state());
  ipcMain.handle(PlatformChannels.StartTensorParallel, async (_event, value: unknown) => plain(() => serve.start(config(value))));
  ipcMain.handle(PlatformChannels.StopTensorParallel, async () => plain(() => serve.stop()));
  ipcMain.handle(PlatformChannels.SendTensorParallelPrompt, async (_event, value: unknown) => {
    const parsed = tensorParallelPromptRequestSchema.safeParse(value);
    if (!parsed.success) throw new Error("Write a prompt of up to 8,000 characters and 1 to 4,096 tokens.");
    return plain(() => serve.prompt(parsed.data));
  });
  ipcMain.handle(PlatformChannels.RunTensorParallelBaseline, async (_event, value: unknown) =>
    plain(() => serve.runBaseline(config(value))));
}
