/**
 * One validated, atomic JSON file for a Model Studio record list (rows 2810 and later). Async IO only,
 * writes are serialized, and an unreadable or invalid file fails closed instead of being overwritten.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { z } from "zod";

export class StudioJsonStore<T> {
  private queue: Promise<unknown> = Promise.resolve();
  private cache: T[] | undefined;

  constructor(private readonly path: string, private readonly schema: z.ZodType<T>) {}

  async load(): Promise<T[]> {
    if (this.cache) return this.cache;
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return (this.cache = []);
      throw error;
    }
    const parsed = (JSON.parse(text) as { records?: unknown }).records;
    if (!Array.isArray(parsed)) throw new Error(`${this.path} is not a Model Studio record file; it was left unchanged.`);
    return (this.cache = parsed.map((record) => this.schema.parse(record)));
  }

  /** Applies `change` to the records and saves them; calls are run one after another. */
  update(change: (records: T[]) => T[]): Promise<T[]> {
    const run = this.queue.then(async () => {
      const next = change([...(await this.load())]).map((record) => this.schema.parse(record));
      await mkdir(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.${randomUUID()}.partial`;
      await writeFile(temporary, JSON.stringify({ version: 1, records: next }, null, 1), { mode: 0o600 });
      await rename(temporary, this.path);
      return (this.cache = next);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
