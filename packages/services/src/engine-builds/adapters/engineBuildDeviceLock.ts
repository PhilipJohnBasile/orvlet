// Engine builds (specs/agent-built-inference-engines.md, "Candidate lifecycle"): only one
// model-loading measurement or serving process holds the device. The lock is an exclusive file in
// Orvlet-owned run storage naming its holder and process; a holder whose process is gone is stale.
import { open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { EngineBuildDeviceLockPort } from "../app/ports.js";

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export class EngineBuildDeviceLock implements EngineBuildDeviceLockPort {
  constructor(private readonly root: string) {}

  private get path(): string { return join(this.root, "device.lock"); }

  async holder(): Promise<string | null> {
    const text = await readFile(this.path, "utf8").catch(() => null);
    if (text === null) return null;
    const { owner, pid } = JSON.parse(text) as { owner: string; pid: number };
    return alive(pid) ? owner : null;
  }

  async acquire(owner: string): Promise<{ release(): Promise<void> }> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const handle = await open(this.path, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") return null;
        throw error;
      });
      if (handle) {
        try { await handle.writeFile(JSON.stringify({ owner, pid: process.pid, since: new Date().toISOString() })); } finally { await handle.close(); }
        let released = false;
        return { release: async () => {
          if (released) return;
          released = true;
          await rm(this.path, { force: true });
        } };
      }
      const current = await this.holder();
      if (current !== null) throw new Error(`The device is held by ${current}; one model-loading process runs at a time.`);
      await rm(this.path, { force: true });
    }
    throw new Error("The device lock could not be acquired.");
  }
}
