import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { withFileLock } from "@orvlet/shared/node";
import { snapshot, type State } from "@orvlet/shared/server-workflows";

export class ServerWorkflowStore {
  private tail = Promise.resolve();
  constructor(private readonly file: string) {}

  async read(): Promise<State> {
    try {
      return snapshot.parse(JSON.parse(await readFile(this.file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return snapshot.parse({ format: 1, sequence: 0, definitions: [], runs: [], signals: [], hooks: [], kv: [] });
    }
  }

  transact<T>(update: (state: State) => T, onCommit?: () => void): Promise<T> {
    const operation = this.tail.then(() => this.write(update, onCommit));
    this.tail = operation.then(() => {}, () => {});
    return operation;
  }

  private async write<T>(update: (state: State) => T, onCommit?: () => void): Promise<T> {
    // Two windows can own different workspaces under the same private data root.
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    return withFileLock(this.file, async () => {
      const state = await this.read();
      const before = JSON.stringify(state);
      const result = update(state);
      const data = JSON.stringify(snapshot.parse(state));
      if (data === before) return result;
      const temp = this.file + "." + randomUUID();
      const handle = await open(temp, "wx", 0o600);
      try {
        try {
          await handle.writeFile(data);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temp, this.file);
      } finally {
        await rm(temp, { force: true });
      }
      onCommit?.();
      return result;
    });
  }
}
