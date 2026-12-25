// Run with: pnpm exec tsx --test packages/services/test/gameEngineCartridge.p9b.test.ts
// Row 2886: the homebrew store kit carries a cartridge package whose header check byte is verified.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectCartridgeRom, writeCartridgePackage } from "../src/game-engine/gameEngineCartridge.ts";

function gbRom(valid: boolean): Buffer {
  const rom = Buffer.alloc(0x8000);
  [0xce, 0xed, 0x66, 0x66, 0xcc, 0x0d, 0x00, 0x0b].forEach((byte, index) => (rom[0x104 + index] = byte));
  rom.write("DEMO GAME", 0x134, "latin1");
  let check = 0;
  for (let index = 0x134; index <= 0x14c; index += 1) check = (check - rom[index]! - 1) & 0xff;
  rom[0x14d] = valid ? check : (check + 1) & 0xff;
  return rom;
}

function gbaRom(): Buffer {
  const rom = Buffer.alloc(0x400);
  rom[0x04] = 0x24;
  rom[0x05] = 0xff;
  rom.write("DEMOGBA", 0xa0, "latin1");
  let check = 0;
  for (let index = 0xa0; index <= 0xbc; index += 1) check = (check - rom[index]!) & 0xff;
  rom[0xbd] = (check - 0x19) & 0xff;
  return rom;
}

test("header check bytes are verified for Game Boy and Game Boy Advance", () => {
  const gb = inspectCartridgeRom(gbRom(true), "game-boy");
  assert.equal(gb.title, "DEMO GAME");
  assert.ok(gb.checkByteOk && gb.nintendoLogoOk);
  assert.equal(gb.paddedToBytes, 32 * 1024);
  assert.equal(inspectCartridgeRom(gbRom(false), "game-boy").checkByteOk, false);
  const gba = inspectCartridgeRom(gbaRom(), "game-boy-advance");
  assert.ok(gba.checkByteOk && gba.nintendoLogoOk);
  assert.equal(gba.paddedToBytes, 1024 * 1024);
  assert.throws(() => inspectCartridgeRom(Buffer.alloc(16), "game-boy"), /0x150/u);
});

test("the cartridge package holds the ROM, a manifest with its hash, label art and publisher notes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cart-"));
  const rom = join(dir, "game.gb");
  await writeFile(rom, gbRom(true));
  const written = await writeCartridgePackage(join(dir, "homebrew"), "demo", "game-boy", rom, "<svg/>");
  assert.equal(written.manifest.header.checkByteOk, true);
  assert.equal(written.manifest.sha256.length, 64);
  const manifest = JSON.parse(await readFile(join(dir, "homebrew/cartridge/cartridge.json"), "utf8"));
  assert.equal(manifest.file, "demo.gb");
  assert.equal(manifest.bytes, 0x8000);
  assert.match(await readFile(join(dir, "homebrew/cartridge/publisher-notes.txt"), "utf8"), /no console BIOS/u);
  assert.equal(written.files.length, 4);
});
