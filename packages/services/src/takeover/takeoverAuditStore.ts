// Durable takeover audits (specs/takeover-audit.md, "The replayable audit"): one small JSON file
// per task under the Host's own data root, holding ordered decisions only. A restart leaves the
// agent in control; the records stay readable and can be exported or replayed.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  parseTakeoverAuditFile,
  type TakeoverAuditFile,
} from "@orvlet/shared/takeover-audit";
import type { TakeoverAuditStorePort } from "./takeoverService.js";

/** Where a task's audit lives; the task key itself is hashed so a path or id is never a file name. */
export function takeoverAuditFilePath(dataRoot: string, taskKey: string): string {
  const digest = createHash("sha256").update(taskKey).digest("hex").slice(0, 32);
  return join(dataRoot, "takeover-audit", "v1", `${digest}.json`);
}

export function createTakeoverAuditFileStore(dataRoot: string): TakeoverAuditStorePort {
  return {
    async load(taskKey) {
      let text: string;
      try {
        text = await readFile(takeoverAuditFilePath(dataRoot, taskKey), "utf8");
      } catch {
        return undefined;
      }
      const parsed = parseTakeoverAuditFile(text);
      return parsed && typeof parsed !== "string" ? parsed : undefined;
    },
    async save(taskKey, file: TakeoverAuditFile) {
      const path = takeoverAuditFilePath(dataRoot, taskKey);
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, "utf8");
      await rename(temporary, path);
    },
  };
}
