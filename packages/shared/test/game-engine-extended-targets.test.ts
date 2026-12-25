// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU contracts for the extended Game Engine Mode targets
// (specs/game-engine-mode.md, rows 2852-2872): open-BIOS policy, ROM
// header verification, TIC-80 cartridge assembly and TI-84 CE .8xp
// container construction. Run with:
// pnpm exec tsx --test packages/shared/test/game-engine-extended-targets.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  assembleTic80LuaCartridge,
  assertOpenBiosPolicy,
  buildTi8xpContainer,
  validateTic80LuaCartridge,
  verifyAtariStPrgHeader,
  verifyAtariXexHeader,
  verifyC64PrgHeader,
  verifySegaRomHeader,
} from "../src/game-engine-extended-targets.js";

function ascii(text: string): Uint8Array {
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
}

test("open-BIOS policy fails closed on empty, remote and proprietary BIOS, allows open BIOS and homebrew", () => {
  assert.equal(assertOpenBiosPolicy("").allowed, false);
  assert.equal(assertOpenBiosPolicy("https://example.invalid/bios.bin").allowed, false);
  assert.equal(assertOpenBiosPolicy("roms/bios7.bin").allowed, false);
  assert.equal(assertOpenBiosPolicy("roms/dc_boot.bin").allowed, false);
  assert.equal(assertOpenBiosPolicy("roms/freebios.bin").allowed, true);
  assert.equal(assertOpenBiosPolicy("roms/emutos.img").allowed, true);
  assert.equal(assertOpenBiosPolicy("homebrew/orvlet_mini_console.rom").allowed, true);
});

test("Sega ROM headers verify the SMS and Mega Drive/Pico signatures at their offsets", () => {
  const sms = new Uint8Array(0x8000);
  sms.set(ascii("TMR SEGA"), 0x7ff0);
  assert.deepEqual(verifySegaRomHeader(sms, "sms"), { ok: true, signature: "TMR SEGA" });
  assert.equal(verifySegaRomHeader(new Uint8Array(0x8000), "sms").ok, false);

  const genesis = new Uint8Array(0x200);
  genesis.set(ascii("SEGA MEGA DRIVE "), 0x100);
  assert.equal(verifySegaRomHeader(genesis, "genesis").ok, true);
  assert.equal(verifySegaRomHeader(genesis, "pico").ok, false);

  const pico = new Uint8Array(0x200);
  pico.set(ascii("SEGA PICO       "), 0x100);
  assert.equal(verifySegaRomHeader(pico, "pico").ok, true);
});

test("C64, Atari XEX and Atari ST headers verify magic and load address", () => {
  const prg = new Uint8Array([0x01, 0x08, 0x00, 0x00]);
  assert.deepEqual(verifyC64PrgHeader(prg), { ok: true, loadAddress: 0x0801 });
  assert.equal(verifyC64PrgHeader(new Uint8Array([0x00, 0x02])).ok, false);
  assert.equal(verifyC64PrgHeader(new Uint8Array([0x01])).ok, false);

  assert.equal(verifyAtariXexHeader(new Uint8Array([0xff, 0xff, 0x00, 0x00, 0x00, 0x00])).ok, true);
  assert.equal(verifyAtariXexHeader(new Uint8Array([0xff, 0x00, 0x00, 0x00, 0x00, 0x00])).ok, false);

  const st = new Uint8Array(28);
  st[0] = 0x60;
  st[1] = 0x1a;
  assert.equal(verifyAtariStPrgHeader(st).ok, true);
  assert.equal(verifyAtariStPrgHeader(new Uint8Array(28)).ok, false);
});

test("TIC-80 cartridge assembly round-trips through validation and reports missing parts", () => {
  const source = assembleTic80LuaCartridge("Orb Catch", "Orvlet");
  assert.match(source, /^-- title:\s+Orb Catch/m);
  assert.match(source, /^-- author:\s+Orvlet/m);
  assert.deepEqual(validateTic80LuaCartridge(source), { ok: true, missing: [] });
  assert.deepEqual(validateTic80LuaCartridge("print('hi')"), {
    ok: false,
    missing: ["-- title:", "-- author:", "-- script: lua", "function TIC()", "cls()"],
  });
  // Newlines in the title are flattened so the header stays one line.
  assert.doesNotMatch(assembleTic80LuaCartridge("Bad\nTitle"), /^-- title:.*\n-- title:/m);
});

test("TI-84 CE .8xp container carries the magic, entry length, payload and a valid checksum", () => {
  const body = new Uint8Array([0x2a, 0x01, 0x02, 0x03]);
  const file = buildTi8xpContainer("orb-catch!", body);
  assert.equal(String.fromCharCode(...file.subarray(0, 10)), "**TI83F*\x1a\x0a");
  assert.equal(file[10], 0);
  const entryLength = new DataView(file.buffer).getUint16(53, true);
  assert.equal(entryLength, 17 + body.length + 2);
  // Entry header: 0x000d marker, protected-program type, sanitized name.
  assert.equal(new DataView(file.buffer).getUint16(55, true), 0x000d);
  assert.equal(file[55 + 4], 0x06);
  assert.equal(String.fromCharCode(...file.subarray(55 + 5, 55 + 13)).replace(/\0/gu, ""), "ORBCATCH");
  assert.deepEqual(file.subarray(55 + 19, 55 + 19 + body.length), body);
  // Trailing checksum is the sum of every entry byte.
  let checksum = 0;
  for (let i = 0; i < entryLength; i++) checksum = (checksum + file[55 + i]!) & 0xffff;
  assert.equal(new DataView(file.buffer).getUint16(55 + entryLength, true), checksum);
});
