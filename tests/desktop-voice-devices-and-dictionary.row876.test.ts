// Run with: pnpm exec tsx --test tests/desktop-voice-devices-and-dictionary.row876.test.ts
// specs/voice-input.md, "Microphone, dictionary and recent dictations", on this Mac's real hardware.
// Both tests are opt-in and need the built helper (pnpm --dir packages/desktop prepare:voice).
//
// 1. ORVLET_VOICE_DEVICE_LIST_TESTS=1: the built helper, started WITHOUT test audio, answers only
//    `inputDevices`. Listing reads Core Audio properties: it opens no device, needs no permission and
//    shows no prompt. The names must be the Mac's own input devices as `system_profiler` lists them.
// 2. ORVLET_VOICE_RECOGNITION_TESTS=1: the real recognizer hears a `say`-generated sentence with an
//    invented word, once without and once with that word in the dictation dictionary; with it the
//    word must come back spelled as entered. The test-audio helper never opens the microphone. On
//    macOS 26+ SpeechAnalyzer needs no Speech Recognition authorization (a tccd log of the run showed
//    no TCC request from the helper); on macOS 14-25 the helper refuses to start without an existing
//    speech authorization and never asks. So no macOS prompt can appear and agents may run it.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  voiceHelperInputDevicesResultSchema,
  voiceHelperStartResultSchema,
  type VoiceHelperEvent,
} from "../packages/shared/src/index.ts";
import { createVoiceHelperClient } from "../packages/desktop/src/main/voice/voiceHelperClient.ts";
import {
  killVoiceHelpers,
  spawnTestVoiceHelper,
  VOICE_HELPER_TEST_ARGS,
  VOICE_HELPER_TEST_TIMEOUT_MS,
  voiceHelperBuilt,
  voiceHelperPath,
  voiceHelperProblem,
} from "./support/voice-helper-harness.ts";

const SESSION = "87687687-6876-4876-8876-876876876876";
const listingChildren = new Set<ChildProcessWithoutNullStreams>();
after(() => {
  for (const child of listingChildren) child.kill("SIGKILL");
  killVoiceHelpers();
});

interface ProfilerDevice {
  readonly _name: string;
  readonly coreaudio_device_input?: number;
  readonly coreaudio_default_audio_input_device?: string;
}

/** Input devices as macOS's own System Information lists them (no Orvlet code involved). */
function systemInputDevices(): Array<{ name: string; isDefault: boolean }> {
  const result = spawnSync("/usr/sbin/system_profiler", ["SPAudioDataType", "-json"], { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as { SPAudioDataType?: Array<{ _items?: ProfilerDevice[] }> };
  const items = (parsed.SPAudioDataType ?? []).flatMap((entry) => entry._items ?? []);
  return items
    .filter((item) => (item.coreaudio_device_input ?? 0) > 0)
    .map((item) => ({ name: item._name, isDefault: item.coreaudio_default_audio_input_device === "spaudio_yes" }));
}

test(
  "the built helper lists this Mac's microphones by name without opening one",
  {
    skip:
      voiceHelperBuilt && process.env.ORVLET_VOICE_DEVICE_LIST_TESTS === "1"
        ? false
        : "set ORVLET_VOICE_DEVICE_LIST_TESTS=1 with a built helper (lists real devices; opens none)",
    timeout: VOICE_HELPER_TEST_TIMEOUT_MS,
  },
  async (t) => {
    // Not the test-audio harness: that mode refuses device listing by design. Only `inputDevices`
    // is sent; the helper exits on its own after 30 s and is killed in `finally`.
    const child = spawn(voiceHelperPath, ["--exit-after", "30"], { stdio: ["pipe", "pipe", "pipe"] });
    listingChildren.add(child);
    const client = createVoiceHelperClient({
      executablePath: voiceHelperPath,
      args: ["--exit-after", "30"],
      logger: { info() {}, warn() {} },
      onEvent: () => {},
      spawnProcess: () => child,
      defaultTimeoutMs: 15_000,
    });
    try {
      const listed = voiceHelperInputDevicesResultSchema.parse(await client.request("inputDevices", {}));
      const expected = systemInputDevices();
      t.diagnostic(`helper: ${JSON.stringify(listed.devices.map((device) => ({ name: device.name, isDefault: device.isDefault })))}`);
      t.diagnostic(`system_profiler: ${JSON.stringify(expected)}`);
      assert.ok(expected.length > 0, "this Mac reports at least one input device");
      for (const device of expected) {
        const match = listed.devices.find((item) => item.name === device.name);
        assert.ok(match, `${device.name} is listed by the helper`);
        assert.equal(match.isDefault, device.isDefault, `${device.name} default flag`);
        assert.ok(match.id.length > 0, "each device has a Core Audio UID to save");
      }
      assert.equal(listed.devices.filter((device) => device.isDefault).length, 1, "exactly one default input");
    } finally {
      await client.terminate().catch(() => undefined);
      child.kill("SIGKILL");
      listingChildren.delete(child);
    }
  },
);

async function recognize(audio: string, vocabulary: string[]): Promise<string> {
  const events: VoiceHelperEvent[] = [];
  const client = createVoiceHelperClient({
    executablePath: voiceHelperPath,
    args: VOICE_HELPER_TEST_ARGS,
    logger: { info() {}, warn() {} },
    onEvent: (event) => events.push(event),
    spawnProcess: () => spawnTestVoiceHelper(),
    defaultTimeoutMs: 10_000,
  });
  try {
    const started = voiceHelperStartResultSchema.parse(
      await client.request("start", { session: SESSION, language: "en-US", punctuation: true, vocabulary, audioFile: audio }),
    );
    assert.equal(started.vocabularyTerms, vocabulary.length);
    assert.equal(started.input, "testAudio");
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    const stopped = (await client.request("stop", { session: SESSION })) as { text: string };
    return stopped.text;
  } finally {
    await client.terminate().catch(() => undefined);
    killVoiceHelpers();
  }
}

test(
  "a dictionary word is spelled as entered by the real recognizer (test audio file)",
  {
    skip:
      voiceHelperBuilt && existsSync("/usr/bin/say") && process.env.ORVLET_VOICE_RECOGNITION_TESTS === "1"
        ? false
        : "set ORVLET_VOICE_RECOGNITION_TESTS=1 to run the real recognizer on a test audio file",
    timeout: VOICE_HELPER_TEST_TIMEOUT_MS,
  },
  async (t) => {
    const problem = await voiceHelperProblem();
    assert.equal(problem, null, problem ?? "");
    const word = process.env.ORVLET_VOICE_DICTIONARY_WORD?.trim() || "Zorvexa";
    const dir = mkdtempSync(join(tmpdir(), "orvlet-voice-876-"));
    try {
      const audio = join(dir, "dictionary.aiff");
      const said = spawnSync("/usr/bin/say", ["-o", audio, `Please send the report to ${word} tomorrow.`], { timeout: 20_000 });
      assert.equal(said.status, 0, String(said.stderr));
      const without = await recognize(audio, []);
      const withWord = await recognize(audio, [word]);
      t.diagnostic(`without the dictionary: ${JSON.stringify(without)}`);
      t.diagnostic(`with "${word}" in the dictionary: ${JSON.stringify(withWord)}`);
      const spelled = new RegExp(`\\b${word}\\b`, "u");
      // Not vacuous: without the dictionary the recognizer must spell the word differently, or the
      // word proves nothing (pick another with ORVLET_VOICE_DICTIONARY_WORD).
      assert.ok(without.trim().length > 0, "the recognizer heard the sentence without the dictionary");
      assert.doesNotMatch(without, spelled, `"${word}" is already recognized without the dictionary; choose a word it misspells`);
      assert.match(withWord, spelled, "the dictionary word comes back spelled as entered");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
