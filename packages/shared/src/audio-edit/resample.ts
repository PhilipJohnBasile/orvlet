import type { PcmAudio } from "./wav.js";

/** Windowed-sinc resampling (Hann window, 16 zero crossings per side) to a new rate. */
export function resampleAudio(audio: PcmAudio, targetRate: number): PcmAudio {
  if (audio.sampleRate === targetRate) return audio;
  const ratio = targetRate / audio.sampleRate;
  const lowpass = Math.min(1, ratio) * 0.97;
  const half = 16 / lowpass;
  const channels = audio.channels.map((source) => {
    const outLength = Math.max(0, Math.round(source.length * ratio));
    const out = new Float32Array(outLength);
    for (let n = 0; n < outLength; n += 1) {
      const center = n / ratio;
      const from = Math.max(0, Math.ceil(center - half));
      const to = Math.min(source.length - 1, Math.floor(center + half));
      let acc = 0;
      let norm = 0;
      for (let k = from; k <= to; k += 1) {
        const d = k - center;
        const x = Math.PI * d * lowpass;
        const sinc = d === 0 ? 1 : Math.sin(x) / x;
        const w = 0.5 + 0.5 * Math.cos((Math.PI * d) / half);
        const weight = sinc * w * lowpass;
        acc += (source[k] as number) * weight;
        norm += weight;
      }
      out[n] = norm > 1e-9 ? acc / norm : 0;
    }
    return out;
  });
  return { sampleRate: targetRate, channels };
}

/** Maps to the requested channel count: mono averages, mono-to-many duplicates, others take the first. */
export function remapChannels(channels: Float32Array[], count: number): Float32Array[] {
  if (channels.length === count) return channels;
  const frames = channels[0]?.length ?? 0;
  if (count === 1) {
    const mono = new Float32Array(frames);
    for (const channel of channels) for (let i = 0; i < frames; i += 1) mono[i] = (mono[i] as number) + (channel[i] as number) / channels.length;
    return [mono];
  }
  if (channels.length === 1) return Array.from({ length: count }, () => (channels[0] as Float32Array).slice());
  return Array.from({ length: count }, (_, c) => (channels[Math.min(c, channels.length - 1)] as Float32Array).slice());
}
