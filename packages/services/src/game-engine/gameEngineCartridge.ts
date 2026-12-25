// Cartridge package for the homebrew store kit (row 2886, specs/game-engine-mode.md "Store packaging"): the ROM image,
// its header facts checked by the same arithmetic real hardware and manufacturers use, label art and a publisher manifest.
// Orvlet ships no BIOS, firmware or third-party ROM: only a ROM the project itself built is packaged.
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type CartridgePlatform = "game-boy" | "game-boy-advance";

export interface CartridgeManifest {
  version: 1;
  platform: CartridgePlatform;
  file: string;
  bytes: number;
  sha256: string;
  /** What the header says about itself, and whether its check byte is right. */
  header: { title: string; checkByteExpected: number; checkByteActual: number; checkByteOk: boolean; nintendoLogoOk: boolean };
  /** Sizes a flash cartridge or mask-ROM manufacturer asks for. */
  media: { romBytes: number; paddedToBytes: number; saveType: "none-declared" };
}

const GB_LOGO_HEAD = [0xce, 0xed, 0x66, 0x66, 0xcc, 0x0d, 0x00, 0x0b];

function nextPowerOfTwo(value: number, floor: number): number {
  let size = floor;
  while (size < value) size *= 2;
  return size;
}

/** Reads a Game Boy or GBA header and checks its check byte (GB: 0x14D over 0x134-0x14C; GBA: 0xBD over 0xA0-0xBC). */
export function inspectCartridgeRom(rom: Buffer, platform: CartridgePlatform): CartridgeManifest["header"] & { paddedToBytes: number } {
  if (platform === "game-boy") {
    if (rom.length < 0x150) throw new Error("A Game Boy ROM needs at least a 0x150-byte header.");
    let check = 0;
    for (let index = 0x134; index <= 0x14c; index += 1) check = (check - rom[index]! - 1) & 0xff;
    const actual = rom[0x14d]!;
    return {
      title: rom.subarray(0x134, 0x144).toString("latin1").replace(/\0+$/u, "").replace(/[^\x20-\x7e]/gu, "").trim(),
      checkByteExpected: check,
      checkByteActual: actual,
      checkByteOk: check === actual,
      nintendoLogoOk: GB_LOGO_HEAD.every((byte, index) => rom[0x104 + index] === byte),
      paddedToBytes: nextPowerOfTwo(rom.length, 32 * 1024),
    };
  }
  if (rom.length < 0xc0) throw new Error("A Game Boy Advance ROM needs at least a 0xC0-byte header.");
  let check = 0;
  for (let index = 0xa0; index <= 0xbc; index += 1) check = (check - rom[index]!) & 0xff;
  check = (check - 0x19) & 0xff;
  const actual = rom[0xbd]!;
  return {
    title: rom.subarray(0xa0, 0xac).toString("latin1").replace(/\0+$/u, "").replace(/[^\x20-\x7e]/gu, "").trim(),
    checkByteExpected: check,
    checkByteActual: actual,
    checkByteOk: check === actual,
    nintendoLogoOk: rom[0x04] === 0x24 && rom[0x05] === 0xff,
    paddedToBytes: nextPowerOfTwo(rom.length, 1024 * 1024),
  };
}

/** Writes `<folder>/cartridge/` with the ROM, a manifest, label art and notes; returns the manifest and the files written. */
export async function writeCartridgePackage(
  folder: string,
  slug: string,
  platform: CartridgePlatform,
  romPath: string,
  label: string,
): Promise<{ manifest: CartridgeManifest; files: string[] }> {
  const rom = await readFile(romPath);
  const header = inspectCartridgeRom(rom, platform);
  const cartridge = join(folder, "cartridge");
  await mkdir(cartridge, { recursive: true });
  const extension = platform === "game-boy" ? "gb" : "gba";
  const file = `${slug}.${extension}`;
  await copyFile(romPath, join(cartridge, file));
  const { paddedToBytes, ...headerFacts } = header;
  const manifest: CartridgeManifest = {
    version: 1,
    platform,
    file,
    bytes: rom.length,
    sha256: createHash("sha256").update(rom).digest("hex"),
    header: headerFacts,
    media: { romBytes: rom.length, paddedToBytes, saveType: "none-declared" },
  };
  await writeFile(join(cartridge, "cartridge.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFile(join(cartridge, "label.svg"), label, "utf8");
  await writeFile(
    join(cartridge, "publisher-notes.txt"),
    `Cartridge package for ${platform === "game-boy" ? "Game Boy" : "Game Boy Advance"} (${file}, ${rom.length} bytes, sha256 ${manifest.sha256}).\n` +
      `Header check byte ${manifest.header.checkByteOk ? "is valid" : "is NOT valid"}. A manufacturer or flash-cartridge maker pads the image to ${paddedToBytes} bytes.\n` +
      "The ROM is the project's own build: no console BIOS, firmware or third-party ROM is included. Sending it to a publisher is the owner's action.\n",
    "utf8",
  );
  return { manifest, files: [file, "cartridge.json", "label.svg", "publisher-notes.txt"].map((name) => join(cartridge, name)) };
}
