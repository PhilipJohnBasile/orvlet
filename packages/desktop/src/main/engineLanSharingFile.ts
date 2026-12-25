// The LAN sharing settings file (specs/orvlet-engine-lan-sharing.md): the plain settings, the
// sealed primary key, the sealed named keys (row 2369) and the HTTPS certificate's public facts,
// with one reader and one atomic writer. Nothing here logs, prints or returns a key.
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { DEFAULT_ORVLET_ENGINE_LAN_SETTINGS, orvletEngineLanSettingsSchema } from "@orvlet/shared/orvlet-engine-lan";
import { namedKeyRecordSchema } from "./engineLanNamedKeys.row2369.js";

export const certificateRecordSchema = z
  .object({
    sealedPassphrase: z.string().max(4096),
    fingerprint: z.string().regex(/^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/u),
    addresses: z.array(z.string().min(1).max(253)).max(80),
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();

export const lanSharingFileSchema = z
  .object({
    version: z.literal(1),
    settings: orvletEngineLanSettingsSchema,
    sealedKey: z.string().max(4096).nullable(),
    /** Further named keys (row 2369), each sealed like the primary key; absent in older files. */
    namedKeys: z.array(namedKeyRecordSchema).max(8).optional(),
    /** HTTPS (specs/orvlet-engine-lan-sharing.md, "HTTPS"); absent until a certificate is made. */
    certificate: certificateRecordSchema.nullable().optional(),
  })
  .strict();
export type LanSharingFile = z.infer<typeof lanSharingFileSchema>;

/** The file, or the defaults when there is none; an unreadable file is a clear, start-over answer. */
export async function readLanSharingFile(path: string): Promise<LanSharingFile> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, settings: { ...DEFAULT_ORVLET_ENGINE_LAN_SETTINGS }, sealedKey: null };
    }
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = undefined;
  }
  const parsed = lanSharingFileSchema.safeParse(raw);
  if (!parsed.success) throw new Error("The LAN sharing settings file cannot be read. Remove engine-lan-sharing.json to start over.");
  return parsed.data;
}

/** Writes owner-only, atomically: the reader never sees a half-written key file. */
export async function writeLanSharingFile(path: string, file: LanSharingFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(lanSharingFileSchema.parse(file), null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}
