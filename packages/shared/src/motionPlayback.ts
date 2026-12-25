import { type MotionDocument } from "./motionDocument.js";
import { motionDurationMs, motionSceneStarts } from "./motionFrame.js";
// ---------------------------------------------------------------------------------------------
// Playback state machine

export interface MotionPlaybackState {
  timeMs: number;
  durationMs: number;
  frameMs: number;
  playing: boolean;
  sceneIndex: number;
  /** Present only when the document has an audio track. */
  audio: { muted: boolean } | null;
}

export type MotionPlaybackAction =
  | { type: "play" }
  | { type: "pause" }
  | { type: "toggle" }
  | { type: "restart" }
  | { type: "seek"; timeMs: number }
  | { type: "step"; frames: number }
  | { type: "selectScene"; index: number }
  | { type: "tick"; deltaMs: number }
  | { type: "mute"; muted: boolean };

export function createMotionPlayback(doc: MotionDocument): MotionPlaybackState {
  return {
    timeMs: 0,
    durationMs: motionDurationMs(doc),
    frameMs: 1000 / doc.fps,
    playing: false,
    sceneIndex: 0,
    audio: doc.audio === null ? null : { muted: false },
  };
}

function sceneIndexAt(doc: MotionDocument, timeMs: number): number {
  const starts = motionSceneStarts(doc);
  for (let index = doc.scenes.length - 1; index >= 0; index -= 1) if (timeMs >= starts[index]!) return index;
  return 0;
}

export function reduceMotionPlayback(
  doc: MotionDocument,
  state: MotionPlaybackState,
  action: MotionPlaybackAction,
): MotionPlaybackState {
  const at = (timeMs: number, playing: boolean): MotionPlaybackState => {
    const clamped = Math.min(state.durationMs, Math.max(0, Number.isFinite(timeMs) ? timeMs : 0));
    return {
      ...state,
      timeMs: clamped,
      playing: playing && clamped < state.durationMs,
      sceneIndex: sceneIndexAt(doc, clamped),
    };
  };
  switch (action.type) {
    case "play":
      return state.timeMs >= state.durationMs ? at(0, true) : at(state.timeMs, true);
    case "pause":
      return at(state.timeMs, false);
    case "toggle":
      return reduceMotionPlayback(doc, state, { type: state.playing ? "pause" : "play" });
    case "restart":
      return at(0, true);
    case "seek":
      return at(action.timeMs, state.playing);
    case "step":
      return at(state.timeMs + action.frames * state.frameMs, false);
    case "selectScene": {
      const index = Math.min(doc.scenes.length - 1, Math.max(0, Math.trunc(action.index)));
      return at(motionSceneStarts(doc)[index]!, state.playing);
    }
    case "tick":
      return state.playing ? at(state.timeMs + Math.max(0, action.deltaMs), true) : state;
    case "mute":
      return state.audio ? { ...state, audio: { muted: action.muted } } : state;
  }
}

