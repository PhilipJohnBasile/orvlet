/**
 * Terminal recordings (specs/terminal-workbench.md, "Recording"): the in-memory recording with its
 * limits, the asciicast v2 file and the frame plan used to render GIF and WebP exports. Pure.
 */

export const RECORDING_MAX_DURATION_MS = 10 * 60 * 1000;
export const RECORDING_MAX_OUTPUT_CHARS = 8 * 1024 * 1024;
export const RECORDING_MAX_FRAMES = 3000;

export interface TerminalRecordingEvent {
  /** Milliseconds since the recording started. */
  t: number;
  data: string;
}

export interface TerminalRecording {
  cols: number;
  rows: number;
  startedAt: number;
  /** The screen when recording started, as text lines. */
  initialScreen: string[];
  events: TerminalRecordingEvent[];
  outputChars: number;
  stoppedReason?: "user" | "duration" | "size" | "closed";
}

export function startTerminalRecording(params: {
  cols: number;
  rows: number;
  startedAt: number;
  initialScreen: readonly string[];
}): TerminalRecording {
  return {
    cols: params.cols,
    rows: params.rows,
    startedAt: params.startedAt,
    initialScreen: params.initialScreen.slice(-params.rows),
    events: [],
    outputChars: 0,
  };
}

/** Adds output; returns the reason to stop when a limit was reached (the chunk is then dropped). */
export function appendRecordingOutput(
  recording: TerminalRecording,
  data: string,
  now: number,
): "duration" | "size" | null {
  const t = Math.max(0, now - recording.startedAt);
  if (t > RECORDING_MAX_DURATION_MS) return "duration";
  if (recording.outputChars + data.length > RECORDING_MAX_OUTPUT_CHARS) return "size";
  recording.events.push({ t, data });
  recording.outputChars += data.length;
  return null;
}

/** What the replay writes first: the saved screen, with the cursor at its end. */
export function recordingPreamble(recording: TerminalRecording): string {
  const lines = [...recording.initialScreen];
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
  // oxlint-disable-next-line eslint(no-control-regex) -- terminal text is filtered for control characters on purpose.
  return `\u001b[0m\u001b[2J\u001b[H${lines.map((line) => line.replace(/[\u0000-\u001f\u007f]/g, "")).join("\r\n")}`;
}

/** An asciicast v2 file (https://docs.asciinema.org/manual/asciicast/v2/). */
export function toAsciicast(recording: TerminalRecording, env: { shell?: string } = {}): string {
  const header = {
    version: 2,
    width: recording.cols,
    height: recording.rows,
    timestamp: Math.floor(recording.startedAt / 1000),
    env: { TERM: "xterm-256color", ...(env.shell ? { SHELL: env.shell } : {}) },
  };
  const lines = [JSON.stringify(header), JSON.stringify([0, "o", recordingPreamble(recording)])];
  for (const event of recording.events) {
    lines.push(JSON.stringify([Number((event.t / 1000).toFixed(6)), "o", event.data]));
  }
  return `${lines.join("\n")}\n`;
}

export interface RecordingFrame {
  /** Events [0, eventCount) are on screen in this frame. */
  eventCount: number;
  delayMs: number;
}

/**
 * Frames at `fps` over the recording's timeline with pauses longer than `idleLimitMs` shortened to
 * it. Frames that show the same events are merged; at most RECORDING_MAX_FRAMES (the interval
 * grows when needed). The last frame is held for one second.
 */
export function planRecordingFrames(
  events: readonly TerminalRecordingEvent[],
  options: { fps: number; idleLimitMs: number },
): RecordingFrame[] {
  const compressed: number[] = [];
  let previous = 0;
  let shift = 0;
  for (const event of events) {
    const gap = event.t - previous;
    if (gap > options.idleLimitMs) shift += gap - options.idleLimitMs;
    compressed.push(event.t - shift);
    previous = event.t;
  }
  const duration = compressed.length > 0 ? compressed[compressed.length - 1]! : 0;
  let interval = 1000 / Math.max(1, Math.min(30, options.fps));
  if (duration / interval > RECORDING_MAX_FRAMES - 2) interval = duration / (RECORDING_MAX_FRAMES - 2);
  const frames: RecordingFrame[] = [{ eventCount: 0, delayMs: 0 }];
  let cursor = 0;
  for (let time = 0; time <= duration + interval; time += interval) {
    while (cursor < compressed.length && compressed[cursor]! <= time) cursor += 1;
    const last = frames[frames.length - 1]!;
    if (cursor === last.eventCount) last.delayMs += interval;
    else frames.push({ eventCount: cursor, delayMs: interval });
  }
  const last = frames[frames.length - 1]!;
  if (last.eventCount < events.length) frames.push({ eventCount: events.length, delayMs: 0 });
  frames[frames.length - 1]!.delayMs += 1000;
  return frames.map((frame) => ({ ...frame, delayMs: Math.round(frame.delayMs) })).filter((frame) => frame.delayMs > 0);
}
