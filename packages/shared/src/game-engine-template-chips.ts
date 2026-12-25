// SPDX-License-Identifier: Apache-2.0
/* eslint-disable max-lines -- five register-level sound chip emulations, each one generated src/apu.ts the project owns. */
// Copyright 2026 Orvlet contributors.
/**
 * Sound chips for the other console-style hardware profiles (specs/game-engine-mode.md, row 2875).
 * Each template is a complete `src/apu.ts` for one chip: a register-level emulation written from the
 * public register documentation, and a tracker driver that writes the chip's own registers (NES 2A03
 * `$4000-$4017`, SN76489 latch/data bytes, SID `$D400-$D418`, YM2612 address/data pairs, SPC700 DSP
 * registers with a BRR sample directory). Original notes only; no copied music or sample data.
 * The PCM is produced from those writes, so a hardware or emulator run would consume the same driver.
 */
export type GameSoundChipId = "nes-2a03" | "sn76489" | "sid-6581" | "ym2612" | "spc700";

/** Shared by every chip: note tables, the original tune and the MusicBox wrapper the runtime expects. */
const COMMON = String.raw`
const SAMPLE_RATE = 48000;
const LEAD = [72, 0, 76, 0, 79, 0, 76, 0, 77, 0, 81, 0, 79, 0, 76, 0, 72, 0, 76, 0, 79, 0, 84, 0, 83, 0, 79, 0, 74, 0, 72, 0];
const HARMONY = [64, 0, 0, 0, 67, 0, 0, 0, 65, 0, 0, 0, 67, 0, 0, 0, 64, 0, 0, 0, 67, 0, 0, 0, 71, 0, 0, 0, 62, 0, 0, 0];
const BASS = [48, 0, 0, 0, 48, 0, 0, 0, 53, 0, 0, 0, 55, 0, 0, 0, 48, 0, 0, 0, 52, 0, 0, 0, 55, 0, 0, 0, 43, 0, 0, 0];
export function noteHz(note: number): number {
  return 440 * Math.pow(2, (note - 69) / 12);
}
export interface MusicBox {
  enable(): Promise<string>;
  tick(frame: number): void;
  sfx(name: "jump" | "collect" | "clear" | "hurt"): void;
  status(): Record<string, unknown>;
  renderSeconds(seconds: number): { samples: number; rms: number };
  /** The rendered PCM itself (mono float, 48 kHz), for playtest audio capture and tests. */
  renderPcm(seconds: number): Float32Array;
  dispose(): void;
}
interface Chip {
  render(frames: number, out?: Float32Array): Float32Array;
  stats(): Record<string, unknown>;
}
export function makeMusicBox(chip: Chip, step: (index: number) => void, effect: (name: "jump" | "collect" | "clear" | "hurt") => void): MusicBox {
  let context: AudioContext | null = null;
  let node: ScriptProcessorNode | null = null;
  let state = "not-started";
  let index = 0;
  let lastFrame = -1;
  const driver = (frame: number) => {
    if (frame <= lastFrame) return;
    lastFrame = frame;
    if (frame % 8 !== 0) return;
    step(index % 32);
    index += 1;
  };
  return {
    async enable() {
      try {
        if (!context) {
          context = new AudioContext({ sampleRate: SAMPLE_RATE });
          node = context.createScriptProcessor(2048, 0, 1);
          node.onaudioprocess = (event) => { chip.render(event.outputBuffer.length, event.outputBuffer.getChannelData(0)); };
          node.connect(context.destination);
        }
        await context.resume();
        state = context.state;
      } catch (error) {
        state = "unavailable: " + (error instanceof Error ? error.message : String(error));
      }
      return state;
    },
    tick: driver,
    sfx: effect,
    status: () => ({ chip: CHIP.id, chipLabel: CHIP.label, driver: CHIP.driver, step: index, state, mode: node ? "script-processor" : "not-started", ...chip.stats() }),
    renderSeconds(seconds: number) {
      if (index === 0) driver(0);
      const frames = Math.max(1, Math.round(seconds * SAMPLE_RATE));
      const pcm = chip.render(frames);
      let sum = 0;
      for (const value of pcm) sum += value * value;
      return { samples: frames, rms: Math.sqrt(sum / frames) };
    },
    renderPcm(seconds: number) {
      return chip.render(Math.max(1, Math.round(seconds * SAMPLE_RATE)));
    },
    dispose() {
      try { node?.disconnect(); } catch {}
      try { void context?.close(); } catch {}
      context = null;
      node = null;
      state = "stopped";
    },
  };
}
`;

const NES = String.raw`// Orvlet game engine sound: NES Ricoh 2A03 APU register emulation and the game's driver (row 2875).
export const CHIP = { id: "nes-2a03", label: "NES Ricoh 2A03 APU", driver: "nes-apu-registers", channels: ["pulse1", "pulse2", "triangle", "noise"], clockHz: 1789773, registers: "$4000-$4017" };
const CPU = 1789773;
const LENGTHS = [10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14, 12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30];
const NOISE_PERIODS = [4, 8, 16, 32, 64, 96, 128, 160, 202, 254, 380, 508, 762, 1016, 2034, 4068];
const DUTY = [[0, 1, 0, 0, 0, 0, 0, 0], [0, 1, 1, 0, 0, 0, 0, 0], [0, 1, 1, 1, 1, 0, 0, 0], [1, 0, 0, 1, 1, 1, 1, 1]];
interface Pulse { on: boolean; duty: number; halt: boolean; constant: boolean; vol: number; timer: number; phase: number; len: number; env: number; envDiv: number; start: boolean; period: number }
const pulse = (): Pulse => ({ on: false, duty: 0, halt: false, constant: true, vol: 0, timer: 0, phase: 0, len: 0, env: 0, envDiv: 0, start: false, period: 0 });
class Apu2A03 {
  p = [pulse(), pulse()];
  tri = { on: false, ctrl: false, linear: 0, reload: 0, reloadFlag: false, period: 0, timer: 0, step: 0, len: 0 };
  noise = { on: false, halt: false, constant: true, vol: 0, env: 0, envDiv: 0, start: false, len: 0, mode: false, period: 4, timer: 0, shift: 1 };
  writes = 0;
  rendered = 0;
  frameAcc = 0;
  write(address: number, value: number): void {
    this.writes += 1;
    const v = value & 0xff;
    if (address >= 0x4000 && address <= 0x4007) {
      const ch = this.p[(address >> 2) & 1]!;
      switch (address & 3) {
        case 0: ch.duty = v >> 6; ch.halt = (v & 0x20) !== 0; ch.constant = (v & 0x10) !== 0; ch.vol = v & 15; break;
        case 2: ch.period = (ch.period & 0x700) | v; break;
        case 3: ch.period = (ch.period & 0xff) | ((v & 7) << 8); if (ch.on) ch.len = LENGTHS[v >> 3]!; ch.start = true; ch.phase = 0; break;
      }
    } else if (address === 0x4008) { this.tri.ctrl = (v & 0x80) !== 0; this.tri.reload = v & 0x7f; }
    else if (address === 0x400a) this.tri.period = (this.tri.period & 0x700) | v;
    else if (address === 0x400b) { this.tri.period = (this.tri.period & 0xff) | ((v & 7) << 8); if (this.tri.on) this.tri.len = LENGTHS[v >> 3]!; this.tri.reloadFlag = true; }
    else if (address === 0x400c) { this.noise.halt = (v & 0x20) !== 0; this.noise.constant = (v & 0x10) !== 0; this.noise.vol = v & 15; }
    else if (address === 0x400e) { this.noise.mode = (v & 0x80) !== 0; this.noise.period = NOISE_PERIODS[v & 15]!; }
    else if (address === 0x400f) { if (this.noise.on) this.noise.len = LENGTHS[v >> 3]!; this.noise.start = true; }
    else if (address === 0x4015) {
      this.p[0]!.on = (v & 1) !== 0; this.p[1]!.on = (v & 2) !== 0; this.tri.on = (v & 4) !== 0; this.noise.on = (v & 8) !== 0;
      if (!this.p[0]!.on) this.p[0]!.len = 0;
      if (!this.p[1]!.on) this.p[1]!.len = 0;
      if (!this.tri.on) this.tri.len = 0;
      if (!this.noise.on) this.noise.len = 0;
    }
  }
  private quarter(): void {
    for (const ch of [...this.p, this.noise]) {
      if (ch.start) { ch.start = false; ch.env = 15; ch.envDiv = ch.vol; }
      else if (ch.envDiv > 0) ch.envDiv -= 1;
      else { ch.envDiv = ch.vol; if (ch.env > 0) ch.env -= 1; else if (ch.halt) ch.env = 15; }
    }
    if (this.tri.reloadFlag) this.tri.linear = this.tri.reload; else if (this.tri.linear > 0) this.tri.linear -= 1;
    if (!this.tri.ctrl) this.tri.reloadFlag = false;
  }
  private half(): void {
    for (const ch of [...this.p, this.noise]) if (!ch.halt && ch.len > 0) ch.len -= 1;
    if (!this.tri.ctrl && this.tri.len > 0) this.tri.len -= 1;
  }
  render(frames: number, out = new Float32Array(frames)): Float32Array {
    const ratio = CPU / SAMPLE_RATE;
    for (let i = 0; i < frames; i += 1) {
      this.frameAcc += 1 / SAMPLE_RATE;
      while (this.frameAcc >= 1 / 240) { this.frameAcc -= 1 / 240; this.quarter(); this.half2 = !this.half2; if (this.half2) this.half(); }
      let sq = 0;
      for (const ch of this.p) {
        const periodCycles = (ch.period + 1) * 2;
        ch.timer += ratio;
        while (ch.timer >= periodCycles) { ch.timer -= periodCycles; ch.phase = (ch.phase + 1) & 7; }
        const level = ch.constant ? ch.vol : ch.env;
        if (ch.on && ch.len > 0 && ch.period >= 8 && DUTY[ch.duty]![ch.phase]) sq += level;
      }
      const t = this.tri;
      t.timer += ratio;
      while (t.timer >= t.period + 1) { t.timer -= t.period + 1; if (t.len > 0 && t.linear > 0 && t.period >= 2) t.step = (t.step + 1) & 31; }
      const triLevel = t.step < 16 ? 15 - t.step : t.step - 16;
      const n = this.noise;
      n.timer += ratio;
      while (n.timer >= n.period) {
        n.timer -= n.period;
        const bit = (n.shift & 1) ^ ((n.shift >> (n.mode ? 6 : 1)) & 1);
        n.shift = (n.shift >> 1) | (bit << 14);
      }
      const noiseLevel = n.on && n.len > 0 && (n.shift & 1) === 0 ? (n.constant ? n.vol : n.env) : 0;
      const pulseOut = sq > 0 ? 95.88 / (8128 / sq + 100) : 0;
      const tnd = triLevel / 8227 + noiseLevel / 12241;
      const tndOut = tnd > 0 ? 159.79 / (1 / tnd + 100) : 0;
      // The console's output stage blocks DC; a held triangle level is not a sound.
      const mixed = (pulseOut + tndOut) * 1.6;
      this.hp = mixed - this.lastIn + 0.995 * this.hp;
      this.lastIn = mixed;
      out[i] = this.hp;
    }
    this.rendered += frames;
    return out;
  }
  half2 = false;
  hp = 0;
  lastIn = 0;
  stats() { return { registerWrites: this.writes, samplesRendered: this.rendered }; }
}
export function createMusicBox(): MusicBox {
  const apu = new Apu2A03();
  apu.write(0x4015, 0x0f);
  const note = (base: number, midi: number, volume: number, duty: number) => {
    const period = Math.max(8, Math.min(2047, Math.round(CPU / (16 * noteHz(midi))) - 1));
    apu.write(base, (duty << 6) | 0x30 | volume);
    apu.write(base + 2, period & 0xff);
    apu.write(base + 3, 0x08 | (period >> 8));
  };
  return makeMusicBox(apu, (index) => {
    if (LEAD[index]) note(0x4000, LEAD[index]!, 11, 2);
    if (HARMONY[index]) note(0x4004, HARMONY[index]!, 7, 1);
    if (BASS[index]) {
      const period = Math.round(CPU / (32 * noteHz(BASS[index]!))) - 1;
      apu.write(0x4008, 0xff);
      apu.write(0x400a, period & 0xff);
      apu.write(0x400b, 0x08 | (period >> 8));
    }
    if (index % 4 === 2) { apu.write(0x400c, 0x34); apu.write(0x400e, 0x04); apu.write(0x400f, 0x08); }
  }, (name) => {
    if (name === "jump") note(0x4000, 84, 10, 2);
    else if (name === "collect") note(0x4004, 88, 12, 2);
    else if (name === "clear") note(0x4000, 91, 12, 2);
    else { apu.write(0x400c, 0x3f); apu.write(0x400e, 0x07); apu.write(0x400f, 0x18); }
  });
}
`;

const SN76489 = String.raw`// Orvlet game engine sound: SN76489 programmable sound generator (Sega Master System / Genesis PSG) and driver (row 2875).
export const CHIP = { id: "sn76489", label: "SN76489 PSG (Genesis / Master System)", driver: "sn76489-latch-data", channels: ["tone1", "tone2", "tone3", "noise"], clockHz: 3579545, registers: "latch byte 1cctdddd, data byte 0-dddddd" };
const CLOCK = 3579545;
class Sn76489 {
  tone = [0, 0, 0];
  vol = [15, 15, 15, 15];
  counter = [1, 1, 1, 1];
  out = [1, 1, 1, 1];
  noiseCtl = 0;
  shift = 0x8000;
  latch = 0;
  clockAcc = 0;
  writes = 0;
  rendered = 0;
  write(byte: number): void {
    this.writes += 1;
    if (byte & 0x80) {
      this.latch = (byte >> 4) & 7;
      const channel = this.latch >> 1;
      if (this.latch & 1) this.vol[channel] = byte & 15;
      else if (channel < 3) this.tone[channel] = (this.tone[channel]! & 0x3f0) | (byte & 15);
      else { this.noiseCtl = byte & 7; this.shift = 0x8000; }
    } else {
      const channel = this.latch >> 1;
      if (!(this.latch & 1) && channel < 3) this.tone[channel] = (this.tone[channel]! & 0x00f) | ((byte & 0x3f) << 4);
      else if (this.latch & 1) this.vol[channel] = byte & 15;
    }
  }
  private noisePeriod(): number {
    const rate = this.noiseCtl & 3;
    return rate === 3 ? Math.max(1, this.tone[2]!) : 16 << rate;
  }
  render(frames: number, out = new Float32Array(frames)): Float32Array {
    const perSample = CLOCK / 16 / SAMPLE_RATE;
    for (let i = 0; i < frames; i += 1) {
      this.clockAcc += perSample;
      while (this.clockAcc >= 1) {
        this.clockAcc -= 1;
        for (let c = 0; c < 3; c += 1) {
          this.counter[c]! -= 1;
          if (this.counter[c]! <= 0) { this.counter[c] = Math.max(1, this.tone[c]!); this.out[c] = -this.out[c]!; }
        }
        this.counter[3]! -= 1;
        if (this.counter[3]! <= 0) {
          this.counter[3] = this.noisePeriod();
          const white = (this.noiseCtl & 4) !== 0;
          const feedback = white ? (this.shift & 1) ^ ((this.shift >> 3) & 1) : this.shift & 1;
          this.shift = (this.shift >> 1) | (feedback << 15);
          this.out[3] = this.shift & 1 ? 1 : -1;
        }
      }
      let mix = 0;
      for (let c = 0; c < 4; c += 1) {
        const level = this.vol[c] === 15 ? 0 : Math.pow(10, -(this.vol[c]! * 2) / 20);
        mix += this.out[c]! * level;
      }
      out[i] = mix * 0.2;
    }
    this.rendered += frames;
    return out;
  }
  stats() { return { registerWrites: this.writes, samplesRendered: this.rendered }; }
}
export function createMusicBox(): MusicBox {
  const psg = new Sn76489();
  const tone = (channel: number, midi: number, attenuation: number) => {
    const divider = Math.max(1, Math.min(1023, Math.round(CLOCK / (32 * noteHz(midi)))));
    psg.write(0x80 | (channel << 5) | (divider & 15));
    psg.write(divider >> 4);
    psg.write(0x90 | (channel << 5) | attenuation);
  };
  return makeMusicBox(psg, (index) => {
    if (LEAD[index]) tone(0, LEAD[index]!, 1);
    if (HARMONY[index]) tone(1, HARMONY[index]!, 5);
    if (BASS[index]) tone(2, BASS[index]!, 3);
    if (index % 4 === 2) { psg.write(0xe4); psg.write(0xf2); } else psg.write(0xff);
  }, (name) => {
    if (name === "jump") tone(0, 84, 0);
    else if (name === "collect") tone(1, 88, 0);
    else if (name === "clear") tone(0, 91, 0);
    else { psg.write(0xe7); psg.write(0xf0); }
  });
}
`;

const SID = String.raw`// Orvlet game engine sound: MOS 6581 SID register emulation (Commodore 64) and the game's driver (row 2875).
export const CHIP = { id: "sid-6581", label: "MOS 6581 SID (Commodore 64)", driver: "sid-registers", channels: ["voice1", "voice2", "voice3"], clockHz: 985248, registers: "$D400-$D418" };
const CLOCK = 985248;
const ATTACK_MS = [2, 8, 16, 24, 38, 56, 68, 80, 100, 250, 500, 800, 1000, 3000, 5000, 8000];
interface Voice { freq: number; pulse: number; control: number; ad: number; sr: number; phase: number; level: number; stage: number; lfsr: number }
class Sid6581 {
  voices: Voice[] = [0, 1, 2].map(() => ({ freq: 0, pulse: 2048, control: 0, ad: 0, sr: 0, phase: 0, level: 0, stage: 0, lfsr: 0x7ffff8 }));
  master = 0;
  writes = 0;
  rendered = 0;
  write(register: number, value: number): void {
    this.writes += 1;
    const v = value & 0xff;
    if (register === 24) { this.master = v & 15; return; }
    if (register > 20) return;
    const voice = this.voices[Math.floor(register / 7)]!;
    switch (register % 7) {
      case 0: voice.freq = (voice.freq & 0xff00) | v; break;
      case 1: voice.freq = (voice.freq & 0x00ff) | (v << 8); break;
      case 2: voice.pulse = (voice.pulse & 0xf00) | v; break;
      case 3: voice.pulse = (voice.pulse & 0x0ff) | ((v & 15) << 8); break;
      case 4: {
        const gateBefore = (voice.control & 1) !== 0;
        voice.control = v;
        if (!gateBefore && (v & 1)) voice.stage = 1;
        else if (gateBefore && !(v & 1)) voice.stage = 4;
        break;
      }
      case 5: voice.ad = v; break;
      case 6: voice.sr = v; break;
    }
  }
  private advanceEnvelope(voice: Voice): void {
    const step = (ms: number) => 1 / Math.max(1, (ms / 1000) * SAMPLE_RATE);
    if (voice.stage === 1) { voice.level += step(ATTACK_MS[voice.ad >> 4]!); if (voice.level >= 1) { voice.level = 1; voice.stage = 2; } }
    else if (voice.stage === 2) { const sustain = (voice.sr >> 4) / 15; voice.level -= step(ATTACK_MS[voice.ad & 15]! * 3); if (voice.level <= sustain) { voice.level = sustain; voice.stage = 3; } }
    else if (voice.stage === 4) { voice.level -= step(ATTACK_MS[voice.sr & 15]! * 3); if (voice.level <= 0) { voice.level = 0; voice.stage = 0; } }
  }
  render(frames: number, out = new Float32Array(frames)): Float32Array {
    const perSample = CLOCK / SAMPLE_RATE;
    for (let i = 0; i < frames; i += 1) {
      let mix = 0;
      for (const voice of this.voices) {
        const previous = voice.phase;
        voice.phase = (voice.phase + voice.freq * perSample) % 16777216;
        if (voice.phase < previous && (voice.phase >> 0) >= 0) {
          const bit = ((voice.lfsr >> 22) ^ (voice.lfsr >> 17)) & 1;
          voice.lfsr = ((voice.lfsr << 1) | bit) & 0x7fffff;
        }
        this.advanceEnvelope(voice);
        const top = voice.phase / 16777216;
        let wave = 0;
        const control = voice.control;
        if (control & 0x10) wave += top < 0.5 ? top * 4 - 1 : 3 - top * 4;
        if (control & 0x20) wave += top * 2 - 1;
        if (control & 0x40) wave += (voice.phase >> 12) < voice.pulse ? 1 : -1;
        if (control & 0x80) wave += ((voice.lfsr & 0xff) / 127.5) - 1;
        mix += wave * voice.level;
      }
      out[i] = (mix / 3) * (this.master / 15);
    }
    this.rendered += frames;
    return out;
  }
  stats() { return { registerWrites: this.writes, samplesRendered: this.rendered }; }
}
export function createMusicBox(): MusicBox {
  const sid = new Sid6581();
  sid.write(24, 15);
  const play = (voice: number, midi: number, waveform: number, ad: number, sr: number) => {
    const base = voice * 7;
    const freq = Math.round((noteHz(midi) * 16777216) / CLOCK);
    sid.write(base, freq & 0xff);
    sid.write(base + 1, freq >> 8);
    sid.write(base + 2, 0x00);
    sid.write(base + 3, 0x08);
    sid.write(base + 5, ad);
    sid.write(base + 6, sr);
    sid.write(base + 4, waveform);
    sid.write(base + 4, waveform | 1);
  };
  return makeMusicBox(sid, (index) => {
    if (LEAD[index]) play(0, LEAD[index]!, 0x40, 0x09, 0xa9);
    if (HARMONY[index]) play(1, HARMONY[index]!, 0x20, 0x29, 0x8a);
    if (BASS[index]) play(2, BASS[index]!, 0x10, 0x08, 0xf8);
  }, (name) => {
    if (name === "jump") play(0, 84, 0x40, 0x00, 0xf0);
    else if (name === "collect") play(1, 88, 0x40, 0x00, 0xf0);
    else if (name === "clear") play(0, 91, 0x20, 0x00, 0xf0);
    else play(2, 36, 0x80, 0x00, 0xf0);
  });
}
`;

const YM2612 = String.raw`// Orvlet game engine sound: Yamaha YM2612 (OPN2) four-operator FM register emulation (Genesis) and driver (row 2875).
export const CHIP = { id: "ym2612", label: "Yamaha YM2612 FM (Genesis)", driver: "ym2612-address-data", channels: ["fm1", "fm2", "fm3", "fm4", "fm5", "fm6"], clockHz: 7670454, registers: "part 0/1 address and data ports" };
const FM_CLOCK = 7670454 / 144;
interface Op { tl: number; mul: number; ar: number; dr: number; sl: number; rr: number; phase: number; level: number; stage: number }
interface Channel { fnum: number; block: number; algorithm: number; feedback: number; ops: Op[]; previous: number[]; keyOn: boolean }
const newOp = (): Op => ({ tl: 0, mul: 1, ar: 31, dr: 0, sl: 0, rr: 15, phase: 0, level: 0, stage: 0 });
const MUL = (m: number) => (m === 0 ? 0.5 : m);
class Ym2612 {
  channels: Channel[] = Array.from({ length: 6 }, () => ({ fnum: 0, block: 0, algorithm: 0, feedback: 0, ops: [newOp(), newOp(), newOp(), newOp()], previous: [0, 0], keyOn: false }));
  addr = [0, 0];
  writes = 0;
  rendered = 0;
  write(port: number, value: number): void {
    this.writes += 1;
    const part = port >> 1;
    if ((port & 1) === 0) { this.addr[part] = value & 0xff; return; }
    const register = this.addr[part]!;
    const v = value & 0xff;
    if (part === 0 && register === 0x28) {
      const channel = (v & 3) + ((v & 4) ? 3 : 0);
      const target = this.channels[channel];
      if (!target || (v & 3) === 3) return;
      target.keyOn = (v & 0xf0) !== 0;
      for (const op of target.ops) { if (target.keyOn) { op.stage = 1; op.phase = 0; } else op.stage = 4; }
      return;
    }
    const channelIndex = (register & 3) + part * 3;
    if ((register & 3) === 3 || channelIndex > 5) return;
    const channel = this.channels[channelIndex]!;
    const opOrder = [0, 2, 1, 3];
    const op = channel.ops[opOrder[(register >> 2) & 3]!]!;
    const group = register & 0xf0;
    if (group === 0x30) op.mul = MUL(v & 15);
    else if (group === 0x40) op.tl = v & 0x7f;
    else if (group === 0x50) op.ar = v & 31;
    else if (group === 0x60) op.dr = v & 31;
    else if (group === 0x80) { op.sl = v >> 4; op.rr = v & 15; }
    else if (register >= 0xa0 && register <= 0xa2) channel.fnum = (channel.fnum & 0x700) | v;
    else if (register >= 0xa4 && register <= 0xa6) { channel.fnum = (channel.fnum & 0xff) | ((v & 7) << 8); channel.block = (v >> 3) & 7; }
    else if (register >= 0xb0 && register <= 0xb2) { channel.algorithm = v & 7; channel.feedback = (v >> 3) & 7; }
  }
  private env(op: Op): number {
    const rate = (n: number) => 1 / Math.max(1, (1.2 - Math.min(31, n) / 28) * SAMPLE_RATE * 0.25);
    if (op.stage === 1) { op.level += rate(op.ar) * 8; if (op.level >= 1) { op.level = 1; op.stage = 2; } }
    else if (op.stage === 2) { const sustain = 1 - op.sl / 15; op.level -= rate(op.dr) * 0.3; if (op.level <= sustain) { op.level = sustain; op.stage = 3; } }
    else if (op.stage === 4) { op.level -= rate(op.rr * 2 + 1) * 3; if (op.level <= 0) { op.level = 0; op.stage = 0; } }
    return op.level * Math.pow(10, -(op.tl * 0.75) / 20);
  }
  render(frames: number, out = new Float32Array(frames)): Float32Array {
    for (let i = 0; i < frames; i += 1) {
      let mix = 0;
      for (const channel of this.channels) {
        const baseHz = (channel.fnum * FM_CLOCK * Math.pow(2, channel.block - 1)) / 1048576;
        const sample = (op: Op, modulation: number): number => {
          op.phase += (baseHz * op.mul * 2 * Math.PI) / SAMPLE_RATE;
          return Math.sin(op.phase + modulation) * this.env(op);
        };
        const [o1, o2, o3, o4] = channel.ops as [Op, Op, Op, Op];
        const feedback = channel.feedback ? ((channel.previous[0]! + channel.previous[1]!) / 2) * Math.pow(2, channel.feedback - 5) * 4 : 0;
        const s1 = sample(o1, feedback);
        channel.previous = [channel.previous[1]!, s1];
        const m = 2.5;
        let carrier = 0;
        switch (channel.algorithm) {
          case 0: carrier = sample(o4, sample(o3, sample(o2, s1 * m) * m) * m); break;
          case 1: carrier = sample(o4, sample(o3, (s1 + sample(o2, 0)) * m) * m); break;
          case 2: carrier = sample(o4, (s1 + sample(o3, sample(o2, 0) * m)) * m); break;
          case 3: carrier = sample(o4, (sample(o2, s1 * m) + sample(o3, 0)) * m); break;
          case 4: carrier = sample(o2, s1 * m) + sample(o4, sample(o3, 0) * m); break;
          case 5: { const a = s1 * m; carrier = sample(o2, a) + sample(o3, a) + sample(o4, a); break; }
          case 6: carrier = sample(o2, s1 * m) + sample(o3, 0) + sample(o4, 0); break;
          default: carrier = s1 + sample(o2, 0) + sample(o3, 0) + sample(o4, 0); break;
        }
        mix += carrier;
      }
      out[i] = mix * 0.18;
    }
    this.rendered += frames;
    return out;
  }
  stats() { return { registerWrites: this.writes, samplesRendered: this.rendered }; }
}
export function createMusicBox(): MusicBox {
  const fm = new Ym2612();
  const reg = (part: number, register: number, value: number) => { fm.write(part * 2, register); fm.write(part * 2 + 1, value); };
  const patch = (channel: number) => {
    const part = channel > 2 ? 1 : 0;
    const c = channel % 3;
    reg(part, 0xb0 + c, (3 << 3) | 4);
    for (let slot = 0; slot < 4; slot += 1) {
      const offset = c + slot * 4;
      reg(part, 0x30 + offset, 0x01);
      reg(part, 0x40 + offset, slot < 2 ? 0x2a : 0x08);
      reg(part, 0x50 + offset, 0x1f);
      reg(part, 0x60 + offset, 0x0a);
      reg(part, 0x80 + offset, 0x45);
    }
  };
  for (let channel = 0; channel < 6; channel += 1) patch(channel);
  const play = (channel: number, midi: number) => {
    const part = channel > 2 ? 1 : 0;
    const c = channel % 3;
    const hz = noteHz(midi);
    let block = 4;
    while (hz / Math.pow(2, block - 1) / (FM_CLOCK / 1048576) > 2047 && block < 7) block += 1;
    while (hz / Math.pow(2, block - 1) / (FM_CLOCK / 1048576) < 600 && block > 0) block -= 1;
    const fnum = Math.round(hz / Math.pow(2, block - 1) / (FM_CLOCK / 1048576));
    reg(part, 0xa4 + c, (block << 3) | (fnum >> 8));
    reg(part, 0xa0 + c, fnum & 0xff);
    const key = channel > 2 ? channel + 1 : channel;
    reg(0, 0x28, key);
    reg(0, 0x28, 0xf0 | key);
  };
  return makeMusicBox(fm, (index) => {
    if (LEAD[index]) play(0, LEAD[index]!);
    if (HARMONY[index]) play(1, HARMONY[index]!);
    if (BASS[index]) play(2, BASS[index]!);
  }, (name) => {
    play(name === "collect" ? 4 : 3, name === "jump" ? 84 : name === "collect" ? 88 : name === "clear" ? 91 : 36);
  });
}
`;

const SPC700 = String.raw`// Orvlet game engine sound: Sony SPC700 S-DSP register emulation (Super Nintendo) with BRR samples and driver (row 2875).
export const CHIP = { id: "spc700", label: "Sony SPC700 S-DSP (Super Nintendo)", driver: "spc700-dsp-brr", channels: ["voice0", "voice1", "voice2", "voice3", "voice4", "voice5", "voice6", "voice7"], clockHz: 32000, registers: "DSP voice registers $x0-$x9, KON $4C, KOFF $5C, DIR $5D" };
const DSP_RATE = 32000;
const RAM = new Uint8Array(65536);
function encodeBrr(samples: Int16Array, loopStart: number): Uint8Array {
  const blocks = samples.length / 16;
  const out = new Uint8Array(blocks * 9);
  for (let block = 0; block < blocks; block += 1) {
    let peak = 1;
    for (let i = 0; i < 16; i += 1) peak = Math.max(peak, Math.abs(samples[block * 16 + i]!));
    let range = 0;
    while (range < 12 && (peak >> range) > 7) range += 1;
    out[block * 9] = (range << 4) | (block === blocks - 1 ? 0x03 : 0x00);
    for (let i = 0; i < 16; i += 2) {
      const hi = Math.max(-8, Math.min(7, Math.round(samples[block * 16 + i]! / (1 << range))));
      const lo = Math.max(-8, Math.min(7, Math.round(samples[block * 16 + i + 1]! / (1 << range))));
      out[block * 9 + 1 + i / 2] = ((hi & 15) << 4) | (lo & 15);
    }
  }
  void loopStart;
  return out;
}
function decodeBrr(address: number): { pcm: Int16Array; end: boolean; loop: boolean } {
  const header = RAM[address]!;
  const range = header >> 4;
  const filter = (header >> 2) & 3;
  const pcm = new Int16Array(16);
  let p1 = 0;
  let p2 = 0;
  for (let i = 0; i < 16; i += 1) {
    const byte = RAM[address + 1 + (i >> 1)]!;
    let nibble = i & 1 ? byte & 15 : byte >> 4;
    if (nibble > 7) nibble -= 16;
    let sample = range <= 12 ? (nibble << range) >> 1 : nibble < 0 ? -2048 : 0;
    if (filter === 1) sample += p1 + (-p1 >> 4);
    else if (filter === 2) sample += (p1 << 1) + ((-((p1 << 1) + p1)) >> 5) - p2 + (p2 >> 4);
    else if (filter === 3) sample += (p1 << 1) + ((-(p1 + (p1 << 2) + (p1 << 3))) >> 6) - p2 + (((p2 << 1) + p2) >> 4);
    sample = (Math.max(-32768, Math.min(32767, sample)) << 17) >> 17;
    pcm[i] = Math.max(-32768, Math.min(32767, sample << 1));
    p2 = p1;
    p1 = sample;
  }
  return { pcm, end: (header & 1) !== 0, loop: (header & 2) !== 0 };
}
interface Voice { volL: number; volR: number; pitch: number; srcn: number; adsr1: number; adsr2: number; address: number; block: Int16Array | null; index: number; counter: number; level: number; stage: number; ended: boolean }
class SDsp {
  regs = new Uint8Array(128);
  voices: Voice[] = Array.from({ length: 8 }, () => ({ volL: 0, volR: 0, pitch: 0, srcn: 0, adsr1: 0, adsr2: 0, address: 0, block: null, index: 0, counter: 0, level: 0, stage: 0, ended: true }));
  writes = 0;
  rendered = 0;
  acc = 0;
  last = 0;
  prev = 0;
  write(register: number, value: number): void {
    this.writes += 1;
    this.regs[register & 0x7f] = value & 0xff;
    const voice = this.voices[register >> 4];
    if (voice && (register & 15) < 10) {
      const v = value & 0xff;
      switch (register & 15) {
        case 0: voice.volL = (v << 24) >> 24; break;
        case 1: voice.volR = (v << 24) >> 24; break;
        case 2: voice.pitch = (voice.pitch & 0x3f00) | v; break;
        case 3: voice.pitch = (voice.pitch & 0xff) | ((v & 0x3f) << 8); break;
        case 4: voice.srcn = v; break;
        case 5: voice.adsr1 = v; break;
        case 6: voice.adsr2 = v; break;
      }
    }
    if (register === 0x4c) {
      for (let i = 0; i < 8; i += 1) if ((value >> i) & 1) this.keyOn(this.voices[i]!);
    } else if (register === 0x5c) {
      for (let i = 0; i < 8; i += 1) if ((value >> i) & 1) this.voices[i]!.stage = 4;
    }
  }
  private keyOn(voice: Voice): void {
    const directory = this.regs[0x5d]! << 8;
    voice.address = RAM[directory + voice.srcn * 4]! | (RAM[directory + voice.srcn * 4 + 1]! << 8);
    const decoded = decodeBrr(voice.address);
    voice.block = decoded.pcm;
    voice.index = 0;
    voice.counter = 0;
    voice.level = 0;
    voice.stage = 1;
    voice.ended = false;
  }
  private envelope(voice: Voice): number {
    const attack = [4100, 2600, 1500, 1000, 640, 380, 260, 160, 96, 64, 40, 24, 16, 10, 6, 0][voice.adsr1 & 15]!;
    const decay = [1200, 740, 440, 290, 180, 110, 74, 37][(voice.adsr1 >> 4) & 7]!;
    const sustain = ((voice.adsr2 >> 5) + 1) / 8;
    const release = 80;
    const step = (ms: number) => 1 / Math.max(1, (ms / 1000) * DSP_RATE);
    if (voice.stage === 1) { voice.level += step(attack); if (voice.level >= 1) { voice.level = 1; voice.stage = 2; } }
    else if (voice.stage === 2) { voice.level -= step(decay); if (voice.level <= sustain) { voice.level = sustain; voice.stage = 3; } }
    else if (voice.stage === 4) { voice.level -= step(release); if (voice.level <= 0) { voice.level = 0; voice.stage = 0; voice.ended = true; } }
    return voice.level;
  }
  private dspSample(): number {
    let mix = 0;
    for (const voice of this.voices) {
      if (voice.ended || !voice.block) continue;
      voice.counter += voice.pitch / 4096;
      while (voice.counter >= 1) {
        voice.counter -= 1;
        voice.index += 1;
        if (voice.index >= 16) {
          const header = RAM[voice.address]!;
          if (header & 1) {
            if (header & 2) { const directory = this.regs[0x5d]! << 8; voice.address = RAM[directory + voice.srcn * 4 + 2]! | (RAM[directory + voice.srcn * 4 + 3]! << 8); }
            else { voice.ended = true; break; }
          } else voice.address += 9;
          voice.block = decodeBrr(voice.address).pcm;
          voice.index = 0;
        }
      }
      if (voice.ended || !voice.block) continue;
      mix += (voice.block[voice.index]! / 32768) * this.envelope(voice) * ((voice.volL + voice.volR) / 254);
    }
    return mix * (((this.regs[0x0c]! << 24) >> 24) / 127);
  }
  render(frames: number, out = new Float32Array(frames)): Float32Array {
    for (let i = 0; i < frames; i += 1) {
      this.acc += DSP_RATE / SAMPLE_RATE;
      while (this.acc >= 1) { this.acc -= 1; this.prev = this.last; this.last = this.dspSample(); }
      out[i] = this.prev + (this.last - this.prev) * this.acc;
    }
    this.rendered += frames;
    return out;
  }
  stats() { return { registerWrites: this.writes, samplesRendered: this.rendered }; }
}
export function createMusicBox(): MusicBox {
  const dsp = new SDsp();
  // Two original single-cycle BRR samples (32 points): a rounded pulse and a soft sine, placed in RAM and
  // listed in the sample directory at $0200 the way a real SPC program lays out its sample table.
  const cycle = (shape: (t: number) => number) => Int16Array.from({ length: 32 }, (_, i) => Math.round(shape(i / 32) * 12000));
  const samples = [cycle((t) => Math.sin(2 * Math.PI * t)), cycle((t) => (t < 0.5 ? 0.7 : -0.7))];
  let cursor = 0x1000;
  samples.forEach((sample, index) => {
    const brr = encodeBrr(sample, 0);
    brr[brr.length - 9] = (brr[brr.length - 9]! & 0xf0) | 0x03;
    RAM.set(brr, cursor);
    RAM[0x200 + index * 4] = cursor & 0xff;
    RAM[0x200 + index * 4 + 1] = cursor >> 8;
    RAM[0x200 + index * 4 + 2] = cursor & 0xff;
    RAM[0x200 + index * 4 + 3] = cursor >> 8;
    cursor += brr.length;
  });
  dsp.write(0x5d, 0x02);
  dsp.write(0x0c, 0x7f);
  const play = (voice: number, midi: number, source: number, volume: number) => {
    const base = voice << 4;
    const pitch = Math.round((noteHz(midi) * 32 * 4096) / DSP_RATE);
    dsp.write(base, volume);
    dsp.write(base + 1, volume);
    dsp.write(base + 2, pitch & 0xff);
    dsp.write(base + 3, pitch >> 8);
    dsp.write(base + 4, source);
    dsp.write(base + 5, 0x8f);
    dsp.write(base + 6, 0xe0);
    dsp.write(0x4c, 1 << voice);
  };
  return makeMusicBox(dsp, (index) => {
    if (LEAD[index]) play(0, LEAD[index]!, 1, 60);
    if (HARMONY[index]) play(1, HARMONY[index]!, 0, 40);
    if (BASS[index]) play(2, BASS[index]!, 0, 70);
  }, (name) => {
    play(name === "collect" ? 4 : 3, name === "jump" ? 84 : name === "collect" ? 88 : name === "clear" ? 91 : 36, name === "hurt" ? 1 : 0, 70);
  });
}
`;

const BODIES: Record<GameSoundChipId, string> = {
  "nes-2a03": NES,
  sn76489: SN76489,
  "sid-6581": SID,
  ym2612: YM2612,
  spc700: SPC700,
};

/** The complete generated `src/apu.ts` for one chip. */
export function gameChipTemplate(chip: GameSoundChipId): string {
  return `${BODIES[chip]}${COMMON}`;
}

export const GAME_SOUND_CHIP_IDS: readonly GameSoundChipId[] = ["nes-2a03", "sn76489", "sid-6581", "ym2612", "spc700"];
