import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** Registers a trusted connection to the agent database, including Host content conversion. */
export function registerTaskStoreConnectionAdmission(
  db: DatabaseSync,
  options: { isDeleting?: () => boolean } = {},
): { token: string; release(): void } {
  const token = randomUUID();
  db.function("orvlet_task_owner", () => token);
  db.function("orvlet_task_owner_pid", () => process.pid);
  db.function("orvlet_task_deleting", () => options.isDeleting?.() ? 1 : 0);
  let released = false;
  return {
    token,
    release() {
      if (released) return;
      released = true;
      // Content conversion also supports databases which predate task admission.
      if (db.prepare("select 1 from sqlite_master where type='table' and name='task_connection_owner'").get()) {
        db.prepare("delete from task_connection_owner where owner_token=?").run(token);
      }
    },
  };
}
