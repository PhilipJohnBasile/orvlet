import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ipcMain } from "electron";

export function registerPresetModelfileFixture(directory: string, events: unknown[]) {
  const source = join(directory, "incoming.Modelfile");
  ipcMain.handle("presets:select-file", () => source);
  ipcMain.handle("presets:file-stat", async (_event, path: string) => {
    assert.equal(path, source);
    const info = await stat(path);
    return { path, size: info.size, type: info.isFile() ? "file" : "directory" };
  });
  ipcMain.handle(
    "presets:file-range",
    async (_event, request: { path: string; offset: number; length: number }) => {
      assert.equal(request.path, source);
      const data = await readFile(request.path);
      return new Uint8Array(data.subarray(request.offset, request.offset + request.length));
    },
  );
  ipcMain.handle(
    "presets:save-file",
    async (_event, request: { data: ArrayBuffer; suggestedName: string }) => {
      const name = basename(request.suggestedName);
      const path = join(directory, name);
      await writeFile(path, Buffer.from(request.data));
      events.push({ action: "export", name });
      return { success: true, path };
    },
  );
  return source;
}
