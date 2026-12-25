// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceClauseChunks.row2413.test.ts
// specs/voice-conversation.md "Clause-sized fragments and time to first audio".
import assert from "node:assert/strict";
import test from "node:test";
import { createSpeechChunker, VOICE_CLAUSE_MIN_CHARS } from "../src/lib/voiceSpeechChunker.ts";

test("with clauses, a streaming sentence is spoken at its first long-enough clause, before the sentence ends", () => {
  const chunker = createSpeechChunker({ clauses: true });
  assert.deepEqual(chunker.push("Well, "), [], "a short clause waits");
  assert.deepEqual(chunker.push("Well, the build finished without any errors, and "), ["Well, the build finished without any errors,"]);
  assert.deepEqual(chunker.push("Well, the build finished without any errors, and the tests all passed too. Next"), ["and the tests all passed too."]);
  assert.deepEqual(chunker.flush(), ["Next"]);
});

test("without the option the behaviour is unchanged: nothing is spoken until the sentence ends", () => {
  const chunker = createSpeechChunker();
  assert.deepEqual(chunker.push("The build finished without any errors, and "), []);
  assert.deepEqual(chunker.push("The build finished without any errors, and the tests passed. "), ["The build finished without any errors, and the tests passed."]);
});

test("decimals, thousands separators and unfinished clauses are never cut", () => {
  const chunker = createSpeechChunker({ clauses: true });
  assert.deepEqual(chunker.push("It processed 1,000 items in 3.5 seconds on this machine"), []);
  assert.equal(VOICE_CLAUSE_MIN_CHARS, 28);
});
