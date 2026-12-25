// `{home}/.orvlet/v2/sidecars.json` (specs/sidecars.md): read with runtime validation; written
// atomically with mode 0600. A file that cannot be read or parsed is reported and never replaced.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SIDECARS_FILE_VERSION, sidecarsFileSchema, type SidecarDefinition } from "@orvlet/shared/sidecars";

export type SidecarStoreRead = { ok: true; sidecars: SidecarDefinition[] } | { ok: false; message: string };

export class SidecarStore {
  constructor(readonly path: string) {}

  async read(): Promise<SidecarStoreRead> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, sidecars: [] };
      return { ok: false, message: "The sidecars file could not be read." };
    }
    let parsed;
    try {
      parsed = sidecarsFileSchema.safeParse(JSON.parse(text));
    } catch {
      return { ok: false, message: "The sidecars file is not valid JSON. Fix or remove it, then restart Orvlet." };
    }
    if (!parsed.success) {
      return { ok: false, message: "The sidecars file is not valid. Fix or remove it, then restart Orvlet." };
    }
    return { ok: true, sidecars: parsed.data.sidecars };
  }

  async write(sidecars: SidecarDefinition[]): Promise<void> {
    const file = sidecarsFileSchema.parse({ version: SIDECARS_FILE_VERSION, sidecars });
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = join(dirname(this.path), `.sidecars.${randomBytes(6).toString("hex")}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, this.path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
}
