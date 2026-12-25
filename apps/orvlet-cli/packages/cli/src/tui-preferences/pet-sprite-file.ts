// Custom footer-pet sprite files (specs/tui-v508-terminal-additions.md, "Ambient pet in the footer"):
// the CLI reads the user's file (bounded) and validates it; the TUI only receives the result.
import { open } from "node:fs/promises";
import {
  parseTuiPetSprite,
  TUI_PET_SPRITE_MAX_BYTES,
  type TuiPetPreference,
  type TuiPetSprite,
} from "@orvlet/contracts";

export async function readTuiPetSpriteFile(path: string): Promise<TuiPetSprite | { problem: string }> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { problem: code === "ENOENT" ? "the file does not exist" : "the file cannot be read" };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { problem: "it is not a file" };
    const buffer = Buffer.alloc(TUI_PET_SPRITE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > TUI_PET_SPRITE_MAX_BYTES) return { problem: `the file is larger than ${TUI_PET_SPRITE_MAX_BYTES / 1024} KiB` };
    return parseTuiPetSprite(buffer.subarray(0, bytesRead).toString("utf8"));
  } finally {
    await handle.close();
  }
}

/** The pet preference with its custom sprite attached, or off with a problem for the status bar. */
export async function resolveTuiPetPreference(
  pet: TuiPetPreference | undefined,
): Promise<{ pet?: TuiPetPreference; problem?: string }> {
  if (!pet || pet.name !== "custom" || !pet.spritePath) return pet ? { pet } : {};
  const sprite = await readTuiPetSpriteFile(pet.spritePath);
  if ("problem" in sprite) {
    return { pet: { name: "off" }, problem: `Pet sprite ${pet.spritePath}: ${sprite.problem}; the pet is off.` };
  }
  return { pet: { ...pet, sprite } };
}
