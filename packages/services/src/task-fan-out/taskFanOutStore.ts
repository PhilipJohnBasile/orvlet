import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  validateTaskFanOutResult,
  type TaskFanOutResult,
} from "@orvlet/shared";

/** Host-owned batch records (specs/task-fan-out-row3141.md). One writer: the service. */
export interface TaskFanOutStore {
  read(batchId: string): Promise<TaskFanOutResult | null>;
  write(result: TaskFanOutResult): Promise<void>;
}

export function createTaskFanOutStore(
  rootDir: () => string,
  onWarning?: (message: string) => void,
): TaskFanOutStore {
  const fileOf = (batchId: string) => join(rootDir(), `${batchId}.json`);
  return {
    async read(batchId) {
      let text: string;
      try {
        text = await readFile(fileOf(batchId), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        onWarning?.(`The fan-out record ${batchId} is not valid JSON; retry was stopped.`);
        throw new Error("The saved fan-out record is corrupt; retry was stopped to prevent duplicate tasks.");
      }
      const validated = validateTaskFanOutResult(parsed);
      if (!validated.ok) {
        onWarning?.(`The fan-out record ${batchId} is not valid; retry was stopped.`);
        throw new Error("The saved fan-out record is invalid; retry was stopped to prevent duplicate tasks.");
      }
      return validated.value;
    },
    async write(result) {
      const dir = rootDir();
      await mkdir(dir, { recursive: true });
      const target = fileOf(result.batchId);
      const temporary = join(dir, `.${result.batchId}.${process.pid}.tmp`);
      await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`, "utf8");
      await rename(temporary, target);
    },
  };
}
