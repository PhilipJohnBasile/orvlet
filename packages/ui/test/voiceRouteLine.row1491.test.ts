// Row 1491: the voice panel's route line (specs/voice-conversation.md, "Route line"). Pure.
import assert from "node:assert/strict";
import test from "node:test";
import {
  describeVoiceRoute,
  INITIAL_VOICE_CONVERSATION_STATE,
  voiceConversationReducer,
} from "../src/lib/voiceConversationState.js";

const SESSION = "11111111-1111-4111-8111-111111111111";

test("the route line reports only what Main and the task reported, and only while capturing", () => {
  const starting = voiceConversationReducer(INITIAL_VOICE_CONVERSATION_STATE, { type: "start" });
  assert.equal(describeVoiceRoute(starting, { replyModel: "m", speech: "systemVoice" }), null);
  assert.equal(describeVoiceRoute(INITIAL_VOICE_CONVERSATION_STATE, { replyModel: "m", speech: "systemVoice" }), null);

  const whisper = voiceConversationReducer(starting, {
    type: "started",
    sessionId: SESSION,
    liveTranscripts: false,
    hearing: { engine: "localWhisper", model: "faster-whisper-base" },
    input: "microphone",
  });
  assert.equal(
    describeVoiceRoute(whisper, { replyModel: "qwen3-8b", speech: "engineVoice" }),
    "Microphone on · hearing with local Whisper (faster-whisper-base) · replies from qwen3-8b · replies spoken with Orvlet Engine voice",
  );
  assert.equal(
    describeVoiceRoute(whisper, { replyModel: "qwen3-8b", speech: "neuralVoice" }),
    "Microphone on · hearing with local Whisper (faster-whisper-base) · replies from qwen3-8b · replies spoken with the neural voice (Qwen3-TTS)",
  );
  assert.equal(whisper.input, "microphone");
  assert.deepEqual(whisper.hearing, { engine: "localWhisper", model: "faster-whisper-base" });

  // An older Main reports neither: those parts are left out, never guessed.
  const older = voiceConversationReducer(starting, { type: "started", sessionId: SESSION, liveTranscripts: true });
  assert.equal(describeVoiceRoute(older, { replyModel: null, speech: "none" }), "Replies not spoken");
  assert.equal(older.hearing, null);

  const device = voiceConversationReducer(starting, { type: "started", sessionId: SESSION, liveTranscripts: true, hearing: { engine: "onDevice" }, input: "testAudio" });
  assert.equal(
    describeVoiceRoute(device, { replyModel: "fixture", speech: "systemVoice" }),
    "Test audio file · hearing with on-device recognition · replies from fixture · replies spoken with system voice",
  );
  // Stop clears the route with the rest of the attempt.
  assert.equal(describeVoiceRoute(voiceConversationReducer(device, { type: "stop" }), { replyModel: "x", speech: "systemVoice" }), null);
});
