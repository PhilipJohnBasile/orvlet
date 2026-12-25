// Live audio spectrum for read-aloud playback and dictation (row 2680, specs/live-voice-mode.md "Live spectrum").
// A tap wraps one audio source in an AnalyserNode; the bars read it each animation frame.
import { useSyncExternalStore } from "react";

export const SPECTRUM_BARS = 16;

/** Reduces FFT magnitudes (0–255) to `bars` averaged groups, each 0–1; the upper half of the FFT is mostly silent speech-wise. */
export function binSpectrum(data: ArrayLike<number>, bars: number = SPECTRUM_BARS): number[] {
  const usable = Math.max(1, Math.floor(data.length * 0.5));
  const out: number[] = [];
  for (let bar = 0; bar < bars; bar += 1) {
    const from = Math.floor((bar * usable) / bars);
    const to = Math.max(from + 1, Math.floor(((bar + 1) * usable) / bars));
    let sum = 0;
    for (let i = from; i < to; i += 1) sum += data[i] ?? 0;
    out.push(Math.min(1, sum / (to - from) / 255));
  }
  return out;
}

export interface SpectrumTap {
  read(): number[];
  stop(): void;
}

let active: SpectrumTap | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

function startTap(context: AudioContext, source: AudioNode, audible: boolean, release: () => void): SpectrumTap {
  const analyser = context.createAnalyser();
  analyser.fftSize = 256;
  source.connect(analyser);
  if (audible) analyser.connect(context.destination);
  const bins = new Uint8Array(analyser.frequencyBinCount);
  let stopped = false;
  const tap: SpectrumTap = {
    read: () => {
      analyser.getByteFrequencyData(bins);
      return binSpectrum(bins);
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      try {
        source.disconnect();
        analyser.disconnect();
      } catch {
        // already disconnected
      }
      release();
      if (active === tap) {
        active = null;
        notify();
      }
    },
  };
  active?.stop();
  active = tap;
  notify();
  return tap;
}

/** Taps a playing `<audio>` element: its sound is routed through the analyser to the speakers. */
export function tapAudioElement(element: HTMLAudioElement): SpectrumTap | null {
  if (typeof AudioContext === "undefined") return null;
  try {
    const context = new AudioContext();
    const tap = startTap(context, context.createMediaElementSource(element), true, () => void context.close().catch(() => undefined));
    element.addEventListener("ended", tap.stop, { once: true });
    element.addEventListener("error", tap.stop, { once: true });
    return tap;
  } catch {
    return null;
  }
}

/** Taps a microphone stream (never routed to the speakers). */
export function tapMediaStream(stream: MediaStream): SpectrumTap | null {
  if (typeof AudioContext === "undefined") return null;
  try {
    const context = new AudioContext();
    return startTap(context, context.createMediaStreamSource(stream), false, () => {
      for (const track of stream.getTracks()) track.stop();
      void context.close().catch(() => undefined);
    });
  } catch {
    return null;
  }
}

export function stopSpectrum(): void {
  active?.stop();
}

export function useSpectrumTap(): SpectrumTap | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => active,
    () => null,
  );
}
