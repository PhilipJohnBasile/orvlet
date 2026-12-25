// SPDX-License-Identifier: Apache-2.0
/* eslint-disable max-lines -- the APU emulation and its tracker driver are one generated src/apu.ts file the project owns. */
// Copyright 2026 Orvlet contributors.
/**
 * The generated game's sound chip (specs/game-engine-mode.md, row 2875). The DMG target gets a
 * register-level emulation of the Game Boy APU (two pulse channels, wave channel, noise channel,
 * frame sequencer, envelopes, sweep and length counters) and a small tracker driver that writes the
 * real NR10-NR52 registers. The PCM is produced from those registers, not from browser beeps, so the
 * same driver is what a hardware or emulator run would consume. Written into the project as
 * `src/apu.ts`; no third-party code and no copyrighted music data.
 */
export const GAME_APU_TEMPLATE = String.raw`// Orvlet game engine sound: Game Boy APU emulation and the game's tracker driver (row 2875).
// Original music and effects, written for the target's real sound chip; no sampled or copied audio.

export const CHIP = {
  id: "gameboy-dmg",
  label: "Game Boy APU (DMG)",
  driver: "gb-apu",
  channels: ["pulse1", "pulse2", "wave", "noise"],
  clockHz: 4194304,
  frameSequencerHz: 512,
};

const CPU_HZ = 4194304;
const FRAME_HZ = 512;
const DUTY = [[0, 0, 0, 0, 0, 0, 0, 1], [1, 0, 0, 0, 0, 0, 0, 1], [1, 0, 0, 0, 0, 1, 1, 1], [0, 1, 1, 1, 1, 1, 1, 0]];

interface Pulse {
  enabled: boolean;
  dac: boolean;
  frequency: number;
  timer: number;
  duty: number;
  dutyPos: number;
  volume: number;
  envInitial: number;
  envDirection: number;
  envPeriod: number;
  envTimer: number;
  length: number;
  lengthEnable: boolean;
  sweepPeriod: number;
  sweepDirection: number;
  sweepShift: number;
  sweepTimer: number;
  sweepShadow: number;
  sweepEnabled: boolean;
}

interface Wave {
  enabled: boolean;
  dac: boolean;
  frequency: number;
  timer: number;
  position: number;
  volumeCode: number;
  length: number;
  lengthEnable: boolean;
  sample: Uint8Array;
}

interface Noise {
  enabled: boolean;
  dac: boolean;
  timer: number;
  volume: number;
  envInitial: number;
  envDirection: number;
  envPeriod: number;
  envTimer: number;
  length: number;
  lengthEnable: boolean;
  lfsr: number;
  widthMode: boolean;
  divisor: number;
  clockShift: number;
}

export class GameBoyApu {
  readonly sampleRate: number;
  private frameCounter = 0;
  private frameTimer = 0;
  private cycleRemainder = 0;
  private nr50 = 0x77;
  private nr51 = 0xff;
  private power = true;
  private p1: Pulse;
  private p2: Pulse;
  private wave: Wave;
  private noise: Noise;
  private waveRam = new Uint8Array(16);
  private sampleClock = 0;
  private rendered = 0;
  private writes = 0;
  private lastRms = 0;

  constructor(sampleRate = 48000) {
    this.sampleRate = sampleRate;
    this.p1 = this.newPulse();
    this.p2 = this.newPulse();
    this.wave = { enabled: false, dac: false, frequency: 0, timer: 0, position: 0, volumeCode: 0, length: 0, lengthEnable: false, sample: new Uint8Array(32) };
    this.noise = { enabled: false, dac: false, timer: 0, volume: 0, envInitial: 0, envDirection: 0, envPeriod: 0, envTimer: 0, length: 0, lengthEnable: false, lfsr: 0x7fff, widthMode: false, divisor: 0, clockShift: 0 };
    // An original 32-step wave table (a soft square-ish bass timbre).
    for (let index = 0; index < 16; index += 1) {
      const value = index < 8 ? 0x9a : 0x56;
      this.waveRam[index] = value;
    }
  }

  private newPulse(): Pulse {
    return { enabled: false, dac: false, frequency: 0, timer: 0, duty: 2, dutyPos: 0, volume: 0, envInitial: 0, envDirection: 0, envPeriod: 0, envTimer: 0, length: 0, lengthEnable: false, sweepPeriod: 0, sweepDirection: 0, sweepShift: 0, sweepTimer: 0, sweepShadow: 0, sweepEnabled: false };
  }

  write(address: number, value: number): void {
    this.writes += 1;
    const register = address & 0xff;
    if (register === 0x26) {
      this.power = (value & 0x80) !== 0;
      if (!this.power) {
        this.p1.enabled = false;
        this.p2.enabled = false;
        this.wave.enabled = false;
        this.noise.enabled = false;
      }
      return;
    }
    if (!this.power) return;
    if (register === 0x24) this.nr50 = value & 0x77;
    else if (register === 0x25) this.nr51 = value & 0xff;
    else if (register >= 0x30 && register <= 0x3f) this.waveRam[register - 0x30] = value;
    else if (register >= 0x10 && register <= 0x14) this.writePulse(this.p1, register - 0x10, value, true);
    else if (register >= 0x16 && register <= 0x19) this.writePulse(this.p2, register - 0x16, value, false);
    else if (register >= 0x1a && register <= 0x1e) this.writeWave(register - 0x1a, value);
    else if (register >= 0x20 && register <= 0x23) this.writeNoise(register - 0x20, value);
    else if (register === 0x15) {
      this.p1.lengthEnable = (value & 0x40) !== 0;
      this.p2.lengthEnable = (value & 0x40) !== 0;
      this.wave.lengthEnable = (value & 0x40) !== 0;
      this.noise.lengthEnable = (value & 0x40) !== 0;
    }
  }

  private writePulse(channel: Pulse, offset: number, value: number, sweep: boolean): void {
    if (offset === 0) {
      if (sweep) {
        channel.sweepPeriod = (value >> 4) & 7;
        channel.sweepDirection = (value >> 3) & 1;
        channel.sweepShift = value & 7;
        channel.sweepEnabled = channel.sweepPeriod !== 0 || channel.sweepShift !== 0;
      }
      channel.duty = (value >> 6) & 3;
      channel.length = 64 - (value & 0x3f);
    } else if (offset === 1) {
      channel.envInitial = (value >> 4) & 0x0f;
      channel.envDirection = (value >> 3) & 1;
      channel.envPeriod = value & 7;
      channel.dac = (value & 0xf8) !== 0;
      if (!channel.dac) channel.enabled = false;
    } else if (offset === 2) {
      channel.frequency = (channel.frequency & 0x700) | value;
    } else if (offset === 3) {
      channel.frequency = (channel.frequency & 0xff) | ((value & 7) << 8);
      if (value & 0x80) this.triggerPulse(channel);
      channel.lengthEnable = (value & 0x40) !== 0;
    }
  }

  private triggerPulse(channel: Pulse): void {
    channel.enabled = channel.dac;
    channel.timer = Math.max(4, (2048 - channel.frequency) * 4);
    channel.dutyPos = 0;
    channel.volume = channel.envInitial;
    channel.envTimer = channel.envPeriod === 0 ? 8 : channel.envPeriod;
    channel.sweepShadow = channel.frequency;
    channel.sweepTimer = channel.sweepPeriod === 0 ? 8 : channel.sweepPeriod;
    if (channel.length === 0) channel.length = 64;
  }

  private writeWave(offset: number, value: number): void {
    const wave = this.wave;
    if (offset === 0) {
      wave.dac = (value & 0x80) !== 0;
      if (!wave.dac) wave.enabled = false;
    } else if (offset === 1) {
      wave.length = 256 - value;
    } else if (offset === 2) {
      wave.frequency = (wave.frequency & 0x700) | value;
    } else if (offset === 3) {
      wave.frequency = (wave.frequency & 0xff) | ((value & 7) << 8);
      wave.volumeCode = (value >> 5) & 3;
      if (value & 0x80) {
        wave.enabled = wave.dac;
        wave.timer = Math.max(2, (2048 - wave.frequency) * 2);
        wave.position = 0;
        if (wave.length === 0) wave.length = 256;
      }
      wave.lengthEnable = (value & 0x40) !== 0;
    }
  }

  private writeNoise(offset: number, value: number): void {
    const noise = this.noise;
    if (offset === 0) {
      noise.length = 64 - (value & 0x3f);
    } else if (offset === 1) {
      noise.envInitial = (value >> 4) & 0x0f;
      noise.envDirection = (value >> 3) & 1;
      noise.envPeriod = value & 7;
      noise.dac = (value & 0xf8) !== 0;
      if (!noise.dac) noise.enabled = false;
    } else if (offset === 2) {
      noise.clockShift = (value >> 4) & 0x0f;
      noise.widthMode = (value & 8) !== 0;
      noise.divisor = value & 7;
    } else if (offset === 3) {
      if (value & 0x80) {
        noise.enabled = noise.dac;
        noise.timer = Math.max(8, (noise.divisor === 0 ? 8 : noise.divisor * 16) << noise.clockShift);
        noise.lfsr = 0x7fff;
        noise.volume = noise.envInitial;
        noise.envTimer = noise.envPeriod === 0 ? 8 : noise.envPeriod;
        if (noise.length === 0) noise.length = 64;
      }
      noise.lengthEnable = (value & 0x40) !== 0;
    }
  }

  private stepFrameSequencer(): void {
    this.frameCounter = (this.frameCounter + 1) & 7;
    if (this.frameCounter % 2 === 0) this.stepLength();
    if (this.frameCounter === 2 || this.frameCounter === 6) this.stepSweep();
    if (this.frameCounter === 7) this.stepEnvelope();
  }

  private stepLength(): void {
    for (const channel of [this.p1, this.p2]) {
      if (channel.lengthEnable && channel.length > 0) {
        channel.length -= 1;
        if (channel.length === 0) channel.enabled = false;
      }
    }
    if (this.wave.lengthEnable && this.wave.length > 0) {
      this.wave.length -= 1;
      if (this.wave.length === 0) this.wave.enabled = false;
    }
    if (this.noise.lengthEnable && this.noise.length > 0) {
      this.noise.length -= 1;
      if (this.noise.length === 0) this.noise.enabled = false;
    }
  }

  private stepSweep(): void {
    const channel = this.p1;
    if (!channel.sweepEnabled) return;
    if (channel.sweepTimer > 0) {
      channel.sweepTimer -= 1;
      return;
    }
    channel.sweepTimer = channel.sweepPeriod === 0 ? 8 : channel.sweepPeriod;
    const delta = channel.sweepShadow >> channel.sweepShift;
    const next = channel.sweepDirection === 1 ? channel.sweepShadow - delta : channel.sweepShadow + delta;
    if (next > 0x7ff || next < 0) {
      channel.enabled = false;
      return;
    }
    if (channel.sweepShift !== 0) {
      channel.sweepShadow = next;
      channel.frequency = next;
    }
  }

  private stepEnvelope(): void {
    for (const channel of [this.p1, this.p2]) {
      if (channel.envPeriod === 0) continue;
      if (channel.envTimer > 0) channel.envTimer -= 1;
      if (channel.envTimer === 0) {
        channel.envTimer = channel.envPeriod;
        if (channel.envDirection === 1 && channel.volume < 15) channel.volume += 1;
        else if (channel.envDirection === 0 && channel.volume > 0) channel.volume -= 1;
      }
    }
    const noise = this.noise;
    if (noise.envPeriod !== 0) {
      if (noise.envTimer > 0) noise.envTimer -= 1;
      if (noise.envTimer === 0) {
        noise.envTimer = noise.envPeriod;
        if (noise.envDirection === 1 && noise.volume < 15) noise.volume += 1;
        else if (noise.envDirection === 0 && noise.volume > 0) noise.volume -= 1;
      }
    }
  }

  private advance(cycles: number): void {
    this.frameTimer += cycles;
    while (this.frameTimer >= CPU_HZ / FRAME_HZ) {
      this.frameTimer -= CPU_HZ / FRAME_HZ;
      this.stepFrameSequencer();
    }
  }

  private pulseSample(channel: Pulse): number {
    if (!channel.enabled) return 0;
    channel.timer -= 1;
    if (channel.timer <= 0) {
      channel.timer = Math.max(4, (2048 - channel.frequency) * 4);
      channel.dutyPos = (channel.dutyPos + 1) & 7;
    }
    return DUTY[channel.duty]![channel.dutyPos] ? channel.volume / 15 : 0;
  }

  private waveSample(): number {
    const wave = this.wave;
    if (!wave.enabled) return 0;
    wave.timer -= 1;
    if (wave.timer <= 0) {
      wave.timer = Math.max(2, (2048 - wave.frequency) * 2);
      wave.position = (wave.position + 1) & 31;
    }
    const byte = wave.sample[wave.position >> 1]!;
    const nibble = wave.position & 1 ? byte & 0x0f : byte >> 4;
    const shift = wave.volumeCode === 0 ? 4 : wave.volumeCode === 1 ? 0 : wave.volumeCode === 2 ? 1 : 2;
    return (nibble >> shift) / 15;
  }

  private noiseSample(): number {
    const noise = this.noise;
    if (!noise.enabled) return 0;
    noise.timer -= 1;
    if (noise.timer <= 0) {
      noise.timer = Math.max(8, (noise.divisor === 0 ? 8 : noise.divisor * 16) << noise.clockShift);
      const bit = (noise.lfsr & 1) ^ ((noise.lfsr >> 1) & 1);
      noise.lfsr = (noise.lfsr >> 1) | (bit << 14);
      if (noise.widthMode) {
        noise.lfsr = (noise.lfsr & ~0x40) | (bit << 6);
      }
    }
    return (noise.lfsr & 1 ? 0 : noise.volume / 15) * 0.7;
  }

  /** Renders mono PCM from the current registers; this is the APU output, not a browser beep. */
  render(frames: number, out?: Float32Array): Float32Array {
    const buffer = out ?? new Float32Array(frames);
    const cyclesPerSample = CPU_HZ / this.sampleRate;
    let sum = 0;
    for (let index = 0; index < frames; index += 1) {
      this.advance(cyclesPerSample);
      const p1 = this.pulseSample(this.p1) * 0.28;
      const p2 = this.pulseSample(this.p2) * 0.22;
      const wave = this.waveSample() * 0.30;
      const noise = this.noiseSample() * 0.18;
      const left = (p1 * ((this.nr51 >> 4) & 1) + p2 * ((this.nr51 >> 5) & 1) + wave * ((this.nr51 >> 6) & 1) + noise * ((this.nr51 >> 7) & 1)) * (((this.nr50 >> 4) & 7) / 7);
      const right = (p1 * (this.nr51 & 1) + p2 * ((this.nr51 >> 1) & 1) + wave * ((this.nr51 >> 2) & 1) + noise * ((this.nr51 >> 3) & 1)) * ((this.nr50 & 7) / 7);
      const value = Math.max(-1, Math.min(1, (left + right) * 0.5));
      buffer[index] = value;
      sum += value * value;
    }
    this.rendered += frames;
    this.lastRms = Math.sqrt(sum / Math.max(1, frames));
    return buffer;
  }

  stats(): Record<string, unknown> {
    return {
      chip: CHIP.id,
      driver: CHIP.driver,
      sampleRate: this.sampleRate,
      samplesRendered: this.rendered,
      registerWrites: this.writes,
      rms: Math.round(this.lastRms * 10000) / 10000,
      power: this.power,
      channels: {
        pulse1: { enabled: this.p1.enabled, frequency: this.p1.frequency, volume: this.p1.volume, duty: this.p1.duty },
        pulse2: { enabled: this.p2.enabled, frequency: this.p2.frequency, volume: this.p2.volume, duty: this.p2.duty },
        wave: { enabled: this.wave.enabled, frequency: this.wave.frequency, position: this.wave.position },
        noise: { enabled: this.noise.enabled, volume: this.noise.volume, lfsr: this.noise.lfsr },
      },
    };
  }
}

// -------------------------------------------------------------------------------------------------
// The Music Box: an original 32-step tracker and the SFX driver.
// -------------------------------------------------------------------------------------------------

const LEAD = [76, 0, 79, 0, 81, 0, 79, 76, 74, 0, 76, 0, 72, 0, 0, 0, 76, 0, 79, 0, 83, 0, 81, 79, 76, 0, 74, 0, 72, 0, 0, 0];
const HARMONY = [64, 0, 67, 0, 69, 0, 67, 64, 62, 0, 64, 0, 60, 0, 0, 0, 64, 0, 67, 0, 71, 0, 69, 67, 64, 0, 62, 0, 60, 0, 0, 0];
const BASS = [40, 0, 0, 0, 45, 0, 0, 0, 43, 0, 0, 0, 38, 0, 0, 0, 40, 0, 0, 0, 45, 0, 0, 0, 47, 0, 0, 0, 48, 0, 0, 0];

function frequencyForNote(note: number): number {
  return Math.round(440 * Math.pow(2, (note - 69) / 12));
}

function periodForFrequency(frequency: number): number {
  return Math.min(2047, Math.max(0, Math.round(2048 - 131072 / Math.max(1, frequency))));
}

export interface MusicBox {
  enable(): Promise<string>;
  tick(frame: number): void;
  sfx(name: "jump" | "collect" | "clear" | "hurt"): void;
  status(): Record<string, unknown>;
  renderSeconds(seconds: number): { samples: number; rms: number };
  dispose(): void;
}

export function createMusicBox(): MusicBox {
  const apu = new GameBoyApu();
  let context: AudioContext | null = null;
  let node: ScriptProcessorNode | null = null;
  let state = "not-started";
  let step = 0;
  let lastFrame = -1;
  let track = "star-runner-theme";
  let voice = 0;
  const sampleRate = 48000;
  const tickFrames = 8;

  const writeNote = (note: number, channel: number, volume: number, duty: number) => {
    const base = channel === 0 ? 0xff10 : 0xff16;
    const frequency = frequencyForNote(note);
    apu.write(base, (duty << 6) | 0x3f);
    apu.write(base + 1, (volume << 4) | 0x08 | 0x03);
    apu.write(base + 2, periodForFrequency(frequency) & 0xff);
    apu.write(base + 3, 0x80 | ((periodForFrequency(frequency) >> 8) & 7));
  };

  const driver = (frame: number) => {
    if (frame <= lastFrame) return;
    lastFrame = frame;
    if (frame % tickFrames !== 0) return;
    const index = step % 32;
    const lead = LEAD[index]!;
    const harmony = HARMONY[index]!;
    const bass = BASS[index]!;
    if (lead > 0) writeNote(lead, 0, 11, 2);
    if (harmony > 0) writeNote(harmony, 1, 7, 1);
    if (bass > 0) {
      const period = periodForFrequency(frequencyForNote(bass));
      apu.write(0xff1a, 0x80);
      apu.write(0xff1b, 0x40 | 0x20);
      apu.write(0xff1c, 0x20);
      apu.write(0xff1d, period & 0xff);
      apu.write(0xff1e, 0x80 | ((period >> 8) & 7));
    }
    // A noise hi-hat on the offbeat.
    if (index % 4 === 2) {
      apu.write(0xff21, 0x08);
      apu.write(0xff22, 0x11);
      apu.write(0xff23, 0x80 | 0x3f);
    }
    step += 1;
  };

  const tick = (frame: number) => {
    driver(frame);
    if (context && node) {
      // The ScriptProcessor pulls samples in its own callback; the driver only writes registers.
      voice = (voice + 1) % 1000;
    }
  };

  const enable = async (): Promise<string> => {
    try {
      if (!context) {
        context = new AudioContext({ sampleRate });
        node = context.createScriptProcessor(2048, 0, 1);
        node.onaudioprocess = (event) => {
          const buffer = event.outputBuffer.getChannelData(0);
          apu.render(buffer.length, buffer);
        };
        node.connect(context.destination);
      }
      await context.resume();
      state = context.state;
      return state;
    } catch (error) {
      state = "unavailable: " + (error instanceof Error ? error.message : String(error));
      return state;
    }
  };

  const sfx = (name: "jump" | "collect" | "clear" | "hurt") => {
    if (name === "jump") writeNote(84, 0, 10, 2);
    else if (name === "collect") writeNote(88, 1, 12, 2);
    else if (name === "clear") {
      [72, 76, 79, 84].forEach((note, index) => {
        const base = 0xff10;
        const period = periodForFrequency(frequencyForNote(note));
        apu.write(base, 0x3f | (2 << 6));
        apu.write(base + 1, (12 << 4) | 0x08);
        apu.write(base + 2, period & 0xff);
        apu.write(base + 3, 0x80 | ((period >> 8) & 7));
        if (index === 0) return;
      });
    } else {
      apu.write(0xff21, 0x30);
      apu.write(0xff22, 0x23);
      apu.write(0xff23, 0x80 | 0x3f);
    }
  };

  const status = () => ({
    chip: CHIP.id,
    chipLabel: CHIP.label,
    driver: CHIP.driver,
    track,
    step,
    state,
    mode: node ? "script-processor" : "not-started",
    ...apu.stats(),
  });

  return {
    enable,
    tick,
    sfx,
    status,
    renderSeconds(seconds: number) {
      if (step === 0) driver(0);
      const frames = Math.max(1, Math.round(seconds * sampleRate));
      const pcm = apu.render(frames);
      let sum = 0;
      for (const value of pcm) sum += value * value;
      return { samples: frames, rms: Math.sqrt(sum / frames) };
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
