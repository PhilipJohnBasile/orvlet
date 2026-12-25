// User-selected task import/export files (specs/cli-task-commands.md). No model/tool execution.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { TASK_BUNDLE_MAX_FILE_BYTES } from "@orvlet/shared/task-bundle";

export async function readTaskCommandFile(path: string, directory: string): Promise<{ text: string; fileName: string }> {
  const target = resolve(directory, path);
  const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Choose a regular conversation file.");
    if (info.size > TASK_BUNDLE_MAX_FILE_BYTES) throw new Error("The conversation file exceeds the 20 MiB import limit.");
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= TASK_BUNDLE_MAX_FILE_BYTES) {
      const buffer = Buffer.alloc(Math.min(64 * 1024, TASK_BUNDLE_MAX_FILE_BYTES + 1 - total));
      const { bytesRead } = await file.read(buffer);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > TASK_BUNDLE_MAX_FILE_BYTES) throw new Error("The conversation file exceeds the 20 MiB import limit.");
    return { text: Buffer.concat(chunks, total).toString("utf8"), fileName: basename(target) };
  } finally {
    await file.close();
  }
}

export async function writeTaskCommandFile(path: string, content: string): Promise<void> {
  let file;
  try {
    file = await open(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${path} already exists. Choose another path.`);
    throw error;
  }
  try {
    await file.writeFile(content, "utf8");
  } finally {
    await file.close();
  }
}
