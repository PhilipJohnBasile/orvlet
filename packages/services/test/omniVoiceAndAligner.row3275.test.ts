// Run with: pnpm exec tsx --test packages/services/test/omniVoiceAndAligner.row3275.test.ts
// Ledger row #3275: OmniVoice (k2-fsa/OmniVoice) 600+ language Diffusion-LM TTS and native
// Qwen/Qwen3-ForcedAligner-0.6B word timestamps + Qwen3-ASR optional language-hint contract.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { VOICE_PROFILE_CONSENT_STATEMENT } from "@orvlet/shared";
import { encodeWav } from "@orvlet/shared/audio-edit";
import { buildOfflineSpeechWorkerEnv } from "../src/local-speech/omniSpeechWorker.js";
import {
  OMNI_VOICE_SPEC,
  discoverOmniVoiceCheckpoint,
  invokeOmniVoiceSynthesis,
  type OmniVoiceRunner,
} from "../src/local-speech/omniVoiceRoute.js";
import {
  alignTranscriptWithQwenForcedAligner,
  buildQwenAsrTranscriptionContract,
  discoverQwenForcedAligner,
  formatAlignmentOutput,
  validateAsrLanguageHint,
  type QwenForcedAlignerRunner,
} from "../src/local-speech/qwenForcedAligner.js";

function synthToneWav(seconds: number, sampleRate = 24_000): Uint8Array {
  const samples = new Float32Array(Math.round(seconds * sampleRate));
  for (let i = 0; i < samples.length; i += 1) samples[i] = 0.25 * Math.sin((2 * Math.PI * 220 * i) / sampleRate);
  return encodeWav({ sampleRate, channels: [samples] });
}

async function writeProfileFixture(
  dataRoot: string,
  profileId: string,
  options: { consentStatement?: string; tamperWav?: boolean } = {},
): Promise<{ referenceSha256: string }> {
  const dir = join(dataRoot, "voice-profiles", profileId);
  await mkdir(dir, { recursive: true });
  const wav = synthToneWav(2.5, 16_000);
  const sha = createHash("sha256").update(wav).digest("hex");
  await writeFile(join(dir, "reference.wav"), options.tamperWav ? Buffer.concat([wav, Buffer.from([1, 2])]) : wav);
  await writeFile(
    join(dir, "profile.json"),
    JSON.stringify({
      format: "orvlet.voice-profile",
      version: 1,
      id: profileId,
      name: "Consented Test Speaker",
      createdAt: "2026-11-21T00:00:00.000Z",
      reference: { file: "reference.wav", sha256: sha, bytes: wav.byteLength, sampleRate: 16_000, channels: 1, seconds: 2.5, transcript: "Verified consent reference clip." },
      consent: { statement: options.consentStatement ?? VOICE_PROFILE_CONSENT_STATEMENT, givenAt: "2026-11-21T00:00:00.000Z", source: "file", originalName: "speaker.wav" },
    }),
  );
  return { referenceSha256: sha };
}

test("#3275 OmniVoice: discovery, #1271 consent guardrails, honest missing-dependency refusal, and RTF telemetry", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-omnivoice-"));
  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    await mkdir(dataRoot, { recursive: true });
    await mkdir(modelsDir, { recursive: true });

    const emptyDisc = await discoverOmniVoiceCheckpoint({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 32 * 1024 ** 3);
    assert.equal(emptyDisc.checkpoint.installed, false);
    assert.equal(emptyDisc.checkpoint.languagesCount, 600);
    assert.equal(OMNI_VOICE_SPEC.license.id, "cc-by-nc");

    const missingModelRes = await invokeOmniVoiceSynthesis({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      request: { text: "Hello from OmniVoice." },
    });
    assert.equal(missingModelRes.ok, false);
    assert.equal(missingModelRes.fallbackUsed, false);
    if (!missingModelRes.ok) assert.equal(missingModelRes.code, "model-missing");

    const omniDir = join(modelsDir, "k2-fsa--OmniVoice");
    await mkdir(omniDir, { recursive: true });
    await writeFile(join(omniDir, "config.json"), JSON.stringify({ model_type: "omnivoice", sample_rate: 24_000 }));
    await writeFile(join(omniDir, "model.safetensors"), Buffer.alloc(4096));

    assert.equal((await discoverOmniVoiceCheckpoint({ modelsDirectory: modelsDir }, dataRoot)).checkpoint.installed, false);
    await mkdir(join(omniDir, "audio_tokenizer"));
    await writeFile(join(omniDir, "audio_tokenizer/model.safetensors"), Buffer.alloc(32));
    const found = await discoverOmniVoiceCheckpoint({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 32 * 1024 ** 3);
    assert.equal(found.checkpoint.installed, true);
    assert.equal(found.checkpoint.modelDir, omniDir);
    assert.equal(found.checkpoint.weightsMeasured, true);
    assert.equal(found.checkpoint.memoryFit.level, "fits");

    const noRunner = await invokeOmniVoiceSynthesis({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      env: { ORVLET_SPEECH_PYTHON: "/absent/python" },
      request: { text: "No runtime configured." },
    });
    assert.equal(noRunner.ok, false);
    assert.equal(noRunner.fallbackUsed, false);
    if (!noRunner.ok) {
      assert.equal(noRunner.code, "missing-dependency");
      assert.ok((noRunner.missingDependencies?.length ?? 0) > 0);
    }

    let runnerCalls = 0;
    const capturedInputs: Parameters<OmniVoiceRunner["synthesize"]>[0][] = [];
    const wavOut = synthToneWav(2.0, 24_000);
    const runner: OmniVoiceRunner = {
      async synthesize(input) {
        runnerCalls += 1;
        capturedInputs.push(input);
        return { wavBytes: wavOut, loadSeconds: 0.15, elapsedSeconds: 0.5 };
      },
    };

    const rawRefDenied = await invokeOmniVoiceSynthesis({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      request: { text: "Attempt raw clone.", rawReferencePath: "/tmp/unconsented.wav" },
      runner,
    });
    assert.equal(rawRefDenied.ok, false);
    if (!rawRefDenied.ok) assert.equal(rawRefDenied.code, "consent-missing");

    const badConsentId = "vp-11111111-1111-4111-8111-111111111111";
    await writeProfileFixture(dataRoot, badConsentId, { consentStatement: "I kind of agree." });
    const badConsentRes = await invokeOmniVoiceSynthesis({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      request: { text: "Should refuse bad consent.", profileId: badConsentId },
      runner,
    });
    assert.equal(badConsentRes.ok, false);
    if (!badConsentRes.ok) assert.equal(badConsentRes.code, "consent-missing");

    const tamperedId = "vp-22222222-2222-4222-8222-222222222222";
    await writeProfileFixture(dataRoot, tamperedId, { tamperWav: true });
    const tamperedRes = await invokeOmniVoiceSynthesis({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      request: { text: "Should refuse tampered clip.", profileId: tamperedId },
      runner,
    });
    assert.equal(tamperedRes.ok, false);
    if (!tamperedRes.ok) assert.equal(tamperedRes.code, "reference-changed");
    assert.equal(runnerCalls, 0, "refused consent checks must never invoke synthesis runner");

    const validId = "vp-33333333-3333-4333-8333-333333333333";
    const { referenceSha256 } = await writeProfileFixture(dataRoot, validId);
    let clockMs = 1_000;
    const spoken = await invokeOmniVoiceSynthesis({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      request: { text: "Deterministic consented speech.", profileId: validId, language: "fr-CA", deterministic: true, seed: 7 },
      runner,
      nowMs: () => {
        const current = clockMs;
        clockMs += 650;
        return current;
      },
    });
    assert.equal(spoken.ok, true, JSON.stringify(spoken));
    if (!spoken.ok) return;
    assert.equal(spoken.route, "omnivoice");
    assert.equal(spoken.fallbackUsed, false);
    assert.equal(spoken.voiceMode, "voice-profile");
    assert.equal(spoken.profileId, validId);
    assert.equal(spoken.referenceSha256, referenceSha256);
    assert.equal(spoken.consentRecord?.statement, VOICE_PROFILE_CONSENT_STATEMENT);
    assert.equal(spoken.deterministic, true);
    assert.equal(spoken.seed, 7);
    assert.equal(spoken.temperature, 0);
    assert.equal(spoken.audioDurationSeconds, 2);
    assert.equal(spoken.realTimeFactor, 0.25);
    assert.equal(spoken.wavSha256, createHash("sha256").update(wavOut).digest("hex"));
    assert.equal(capturedInputs[0]?.offlineEnv.HF_HUB_OFFLINE, "1");
    assert.equal(capturedInputs[0]?.offlineEnv.TRANSFORMERS_OFFLINE, "1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#3275 Qwen3-ForcedAligner-0.6B: language hints, non-fallback refusals, and JSON/SRT/VTT/TSV outputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-qwen-aligner-"));
  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    await mkdir(dataRoot, { recursive: true });
    await mkdir(modelsDir, { recursive: true });

    const enHint = validateAsrLanguageHint("en_us");
    assert.equal(enHint.ok, true);
    if (enHint.ok) {
      assert.equal(enHint.hint?.bcp47, "en-US");
      assert.equal(enHint.hint?.qwenLanguageName, "English");
    }
    const yueHint = validateAsrLanguageHint("zh-hk");
    assert.equal(yueHint.ok, true);
    if (yueHint.ok) assert.equal(yueHint.hint?.qwenLanguageName, "Cantonese");

    const badHint = validateAsrLanguageHint("123-not-valid");
    assert.equal(badHint.ok, false);
    if (!badHint.ok) assert.equal(badHint.code, "invalid-language-hint");

    const qwenAsrContract = buildQwenAsrTranscriptionContract({ checkpointDir: join(modelsDir, "Qwen3-ASR"), language: "ja" });
    assert.equal(qwenAsrContract.ok, true);
    if (qwenAsrContract.ok) {
      assert.equal(qwenAsrContract.contract.languageHint?.bcp47, "ja");
      assert.equal(qwenAsrContract.contract.nativeSwiftHookStatus, "wired");
    }

    const audioBytes = synthToneWav(2.0, 16_000);
    const missing = await alignTranscriptWithQwenForcedAligner({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      audio: audioBytes,
      transcript: "Hello, world!",
      language: "en-US",
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.fallbackUsed, false);
    if (!missing.ok) assert.equal(missing.code, "model-missing");

    const alignerDir = join(modelsDir, "Qwen--Qwen3-ForcedAligner-0.6B");
    await mkdir(alignerDir, { recursive: true });
    await writeFile(join(alignerDir, "config.json"), JSON.stringify({ model_type: "qwen3_asr", timestamp_token_id: 151705, timestamp_segment_time: 80, support_languages: ["English"], thinker_config: {model_type: "qwen3_forced_aligner"} }));
    await writeFile(join(alignerDir, "model.safetensors"), Buffer.alloc(2048));

    assert.equal((await discoverQwenForcedAligner({ modelsDirectory: modelsDir }, dataRoot)).checkpoint.installed, false);
    await writeFile(join(alignerDir, "vocab.json"), "{}");
    await writeFile(join(alignerDir, "merges.txt"), "#version: 0.2");
    const discovered = await discoverQwenForcedAligner({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 32 * 1024 ** 3);
    assert.equal(discovered.checkpoint.installed, true);
    assert.equal(discovered.checkpoint.modelDir, alignerDir);

    let seenHintBcp47: string | undefined;
    const runner: QwenForcedAlignerRunner = {
      async align(input) {
        seenHintBcp47 = input.languageHint?.bcp47;
        assert.equal(input.offlineEnv.HF_HUB_OFFLINE, "1");
        return {
          durationSeconds: 2.0,
          detectedLanguage: "en-US",
          words: [
            { text: "Hello,", startSeconds: 0.1, endSeconds: 0.55, confidence: 0.98 },
            { text: "\"world\"!", startSeconds: 0.6, endSeconds: 1.25, confidence: 0.95 },
          ],
        };
      },
    };

    const aligned = await alignTranscriptWithQwenForcedAligner({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      audio: audioBytes,
      transcript: "Hello, \"world\" !",
      language: "en-us",
      runner,
    });
    assert.equal(aligned.ok, true, JSON.stringify(aligned));
    if (!aligned.ok) return;
    assert.equal(seenHintBcp47, "en-US");
    assert.equal(aligned.alignment.backend, "qwen3-forced-aligner-0.6b");
    assert.equal(aligned.alignment.fallbackUsed, false);
    assert.equal(aligned.alignment.languageHint, "en-US");

    const jsonOut = formatAlignmentOutput(aligned.alignment, "json");
    assert.equal(jsonOut.ok, true);
    if (jsonOut.ok) {
      const parsed = JSON.parse(jsonOut.text) as { backend: string; fallbackUsed: boolean; languageHint: string; words: unknown[] };
      assert.equal(parsed.backend, "qwen3-forced-aligner-0.6b");
      assert.equal(parsed.fallbackUsed, false);
      assert.equal(parsed.languageHint, "en-US");
      assert.equal(parsed.words.length, 2);
    }

    assert.deepEqual(formatAlignmentOutput(aligned.alignment, "srt"), {
      ok: true,
      format: "srt",
      text: "1\n00:00:00,100 --> 00:00:00,550\nHello,\n\n2\n00:00:00,600 --> 00:00:01,250\n\"world\"!\n",
    });
    assert.deepEqual(formatAlignmentOutput(aligned.alignment, "vtt"), {
      ok: true,
      format: "vtt",
      text: "WEBVTT\n\n00:00:00.100 --> 00:00:00.550\nHello,\n\n00:00:00.600 --> 00:00:01.250\n\"world\"!\n",
    });
    assert.deepEqual(formatAlignmentOutput(aligned.alignment, "tsv"), {
      ok: true,
      format: "tsv",
      text: "index\tword\tstart_seconds\tend_seconds\n1\tHello,\t0.100\t0.550\n2\t\"\"\"world\"\"!\"\t0.600\t1.250\n",
    });

    const partialAlignment = {
      ...aligned.alignment,
      words: [aligned.alignment.words[0]!, { index: 2, text: "\"world\"!", startSeconds: null, endSeconds: null }],
      mismatches: { unmatchedTranscriptWords: ["\"world\"!"], extraRecognizedWords: [] },
    };
    const refusedSrt = formatAlignmentOutput(partialAlignment, "srt");
    assert.equal(refusedSrt.ok, false);
    if (!refusedSrt.ok) assert.equal(refusedSrt.code, "unmatched-word-export-refused");
    assert.equal(formatAlignmentOutput(partialAlignment, "json").ok, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#3275 offline production runners preserve a seeded WAV and its aligned words", {
  skip: !process.env.ORVLET_TEST_OMNI_SPEECH_MODELS,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-real-omni-"));
  const options = {
    discovery: { modelsDirectory: process.env.ORVLET_TEST_OMNI_SPEECH_MODELS },
    dataRoot: root,
    env: { ...process.env, ORVLET_TRAIN_WORKER_DIR: fileURLToPath(new URL("../../desktop/native/train-worker", import.meta.url)) },
  };
  const text = "Hello from the local speech model.";
  const request = { text, seed: 7, deterministic: true };
  try {
    const spoken = await invokeOmniVoiceSynthesis({ ...options, request });
    assert.ok(spoken.ok, spoken.ok ? "" : spoken.message);
    assert.equal(spoken.sampleRate, 24_000);
    const repeat = await invokeOmniVoiceSynthesis({ ...options, request });
    assert.ok(repeat.ok, repeat.ok ? "" : repeat.message);
    assert.equal(repeat.wavSha256, spoken.wavSha256);
    const alignment = { ...options, audio: spoken.audio, transcript: text, language: "en-US" };
    const aligned = await alignTranscriptWithQwenForcedAligner(alignment);
    assert.ok(aligned.ok, aligned.ok ? "" : aligned.message);
    assert.equal(aligned.alignment.words.length, 6);
    assert.deepEqual(aligned.alignment.mismatches.unmatchedTranscriptWords, []);
    const repeatedAlignment = await alignTranscriptWithQwenForcedAligner(alignment);
    assert.deepEqual(repeatedAlignment, aligned);
    const design = await invokeOmniVoiceSynthesis({ ...options, request: { ...request, voiceDescription: "Female, low pitch" } });
    assert.ok(design.ok, design.ok ? "" : design.message);
    const id = "dv-12345678-1234-4123-8123-123456789abc";
    const dir = join(root, "designed-voices", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "voice.wav"), design.audio);
    await writeFile(join(dir, "voice.json"), JSON.stringify({ format: "orvlet.designed-voice", origin: "designed", id,
      reference: { sha256: design.wavSha256, transcript: text } }));
    const stored = await invokeOmniVoiceSynthesis({ ...options, request: { ...request, designedVoiceId: id } });
    assert.ok(stored.ok, stored.ok ? "" : stored.message);
    const profileId = "vp-12345678-1234-4123-8123-123456789abc";
    await writeProfileFixture(root, profileId);
    const cloned = await invokeOmniVoiceSynthesis({ ...options, request: { ...request, profileId } });
    assert.ok(cloned.ok, cloned.ok ? "" : cloned.message);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#3275 worker portability, isolated -I execution, proxy/NODE_OPTIONS stripping, empty config rejection, and symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-omni-b1-"));
  try {
    // 1. Proxy variables (including NO_PROXY/no_proxy) and NODE_OPTIONS are stripped from worker env.
    const cleanedEnv = buildOfflineSpeechWorkerEnv({
      PATH: "/usr/bin",
      HTTP_PROXY: "http://proxy:8080",
      HTTPS_PROXY: "https://proxy:8443",
      ALL_PROXY: "socks5://proxy:1080",
      NO_PROXY: "*",
      http_proxy: "http://proxy:8080",
      https_proxy: "https://proxy:8443",
      all_proxy: "socks5://proxy:1080",
      no_proxy: "localhost",
      NODE_OPTIONS: "--require /bad.js",
    });
    assert.equal(cleanedEnv.HF_HUB_OFFLINE, "1");
    assert.equal(cleanedEnv.TRANSFORMERS_OFFLINE, "1");
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_OPTIONS"]) {
      assert.equal(cleanedEnv[key], undefined, `${key} must be stripped`);
    }

    // 2. Empty {} config.json is rejected (even for explicit model paths), missing aligner support_languages is rejected, and symlinked shards work.
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    await mkdir(dataRoot, { recursive: true });
    await mkdir(modelsDir, { recursive: true });

    const emptyOmniDir = join(modelsDir, "empty-omni");
    await mkdir(join(emptyOmniDir, "audio_tokenizer"), { recursive: true });
    await writeFile(join(emptyOmniDir, "config.json"), "{}");
    await writeFile(join(emptyOmniDir, "model.safetensors"), Buffer.alloc(64));
    await writeFile(join(emptyOmniDir, "audio_tokenizer/model.safetensors"), Buffer.alloc(64));
    assert.equal(
      (await discoverOmniVoiceCheckpoint({ omniVoiceModelPath: emptyOmniDir }, dataRoot, { HOME: root }, 32 * 1024 ** 3)).checkpoint.installed,
      false,
    );

    const realShard = join(root, "omni-shard.safetensors");
    await writeFile(realShard, Buffer.alloc(1024));
    const symOmniDir = join(modelsDir, "k2-fsa--OmniVoice");
    await mkdir(join(symOmniDir, "audio_tokenizer"), { recursive: true });
    await writeFile(join(symOmniDir, "config.json"), JSON.stringify({ model_type: "omnivoice", sample_rate: 24_000 }));
    await symlink(realShard, join(symOmniDir, "model.safetensors"));
    await symlink(realShard, join(symOmniDir, "audio_tokenizer/model.safetensors"));
    const symFound = await discoverOmniVoiceCheckpoint({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 32 * 1024 ** 3);
    assert.equal(symFound.checkpoint.installed, true);
    assert.ok(symFound.checkpoint.weightsBytes >= 2048);

    const noLangAlignerDir = join(modelsDir, "Qwen--Qwen3-ForcedAligner-0.6B");
    await mkdir(noLangAlignerDir, { recursive: true });
    await writeFile(join(noLangAlignerDir, "config.json"), JSON.stringify({ model_type: "qwen3_forced_aligner" }));
    await symlink(realShard, join(noLangAlignerDir, "model.safetensors"));
    await writeFile(join(noLangAlignerDir, "vocab.json"), "{}");
    await writeFile(join(noLangAlignerDir, "merges.txt"), "#version: 0.2");
    assert.equal(
      (await discoverQwenForcedAligner({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 32 * 1024 ** 3)).checkpoint.installed,
      false,
    );

    // Adding support_languages enables discovery with symlinked weights.
    await writeFile(
      join(noLangAlignerDir, "config.json"),
      JSON.stringify({ model_type: "qwen3_forced_aligner", support_languages: ["English"] }),
    );
    const alignFound = await discoverQwenForcedAligner({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 32 * 1024 ** 3);
    assert.equal(alignFound.checkpoint.installed, true);
    assert.ok(alignFound.checkpoint.weightsBytes >= 1024);

    // 3. Python resolution order (ORVLET_AUDIO_PYTHON -> addon.json), dev train-worker fallback (no ORVLET_TRAIN_WORKER_DIR), -I flag, and stderr preservation.
    const spyLog = join(root, "py-spy.jsonl");
    const audioPy = join(root, "audio-python");
    const addonPy = join(root, "addon-python");
    const spyScript = `import json, os, sys
mode = sys.argv[1] if len(sys.argv) > 1 else ""
job = sys.argv[2] if len(sys.argv) > 2 else ""
with open(${JSON.stringify(spyLog)}, "a", encoding="utf-8") as h:
    h.write(json.dumps({
        "isolated": sys.flags.isolated,
        "mode": mode,
        "workerEndsWith": job.endswith("orvlet_omni_speech.py"),
        "httpProxy": os.environ.get("HTTP_PROXY"),
        "noProxy": os.environ.get("NO_PROXY"),
        "nodeOptions": os.environ.get("NODE_OPTIONS"),
    }) + "\\n")
if mode == "fail-stderr":
    sys.stderr.write("worker diagnostic boom\\n")
    sys.exit(7)
if mode == "hang":
    import time
    time.sleep(10)
`;
    const makeSpy = async (targetPath: string, tag: string) => {
      const body = `#!/usr/bin/python3 -I\nimport json, os, sys\nsys.stderr.write(${JSON.stringify(tag)} + "\\n")\nif "-I" not in sys.argv and not sys.flags.isolated:\n    sys.exit(99)\nwith open(${JSON.stringify(spyLog)}, "a", encoding="utf-8") as h:\n    h.write(json.dumps({"tag": ${JSON.stringify(tag)}, "isolated": sys.flags.isolated, "worker": sys.argv[-3] if len(sys.argv) >= 3 else "", "httpProxy": os.environ.get("HTTP_PROXY"), "noProxy": os.environ.get("NO_PROXY"), "nodeOptions": os.environ.get("NODE_OPTIONS")}) + "\\n")\nif os.environ.get("SPY_FAIL") == "1":\n    sys.stderr.write("simulated stderr failure tail\\n")\n    sys.exit(7)\nif os.environ.get("SPY_HANG") == "1":\n    import time; time.sleep(10)\nreq = json.loads(open(sys.argv[-1], "r", encoding="utf-8").read())\nimport hashlib, wave\np = req["wavPath"]\nwith wave.open(p, "wb") as w:\n    w.setparams((1, 2, 24000, 0, "NONE", "not compressed"))\n    w.writeframes(b"\\x10\\x00" * 2400)\nprint(json.dumps({"elapsedMs": 100, "loadMs": 50, "sha256": hashlib.sha256(open(p, "rb").read()).hexdigest(), "sampleRate": 24000}))\n`;
      await writeFile(targetPath, body);
      await chmod(targetPath, 0o755);
    };
    void spyScript;
    await makeSpy(audioPy, "audio-env");
    await makeSpy(addonPy, "addon-json");
    await mkdir(join(dataRoot, "training"), { recursive: true });
    await writeFile(join(dataRoot, "training", "addon.json"), JSON.stringify({ python: addonPy }));

    // ORVLET_AUDIO_PYTHON takes precedence over addon.json, without ORVLET_TRAIN_WORKER_DIR set.
    const viaAudio = await invokeOmniVoiceSynthesis({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      env: { ORVLET_AUDIO_PYTHON: audioPy, HTTP_PROXY: "http://proxy:8080", NO_PROXY: "*", NODE_OPTIONS: "--require /x.js" },
      request: { text: "Hello via ORVLET_AUDIO_PYTHON." },
    });
    assert.equal(viaAudio.ok, true, JSON.stringify(viaAudio));

    // When ORVLET_AUDIO_PYTHON is unset, falls back to addon.json.
    const viaAddon = await invokeOmniVoiceSynthesis({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      env: { HTTP_PROXY: "http://proxy:8080", no_proxy: "localhost", NODE_OPTIONS: "--bad" },
      request: { text: "Hello via addon python." },
    });
    assert.equal(viaAddon.ok, true, JSON.stringify(viaAddon));

    const spyRows = (await readFile(spyLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { tag: string; isolated: number; worker: string; httpProxy: string | null; noProxy: string | null; nodeOptions: string | null });
    assert.equal(spyRows[0]?.tag, "audio-env");
    assert.equal(spyRows[1]?.tag, "addon-json");
    for (const row of spyRows) {
      assert.equal(row.isolated, 1, "worker must run with python -I");
      assert.ok(row.worker.endsWith("packages/desktop/native/train-worker/orvlet_omni_speech.py"), `unexpected worker path: ${row.worker}`);
      assert.equal(row.httpProxy, null);
      assert.equal(row.noProxy, null);
      assert.equal(row.nodeOptions, null);
    }

    // Preserves non-zero exit code & sanitized stderr detail.
    const failedStderr = await invokeOmniVoiceSynthesis({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      env: { ORVLET_AUDIO_PYTHON: audioPy, SPY_FAIL: "1" },
      request: { text: "Trigger worker failure." },
    });
    assert.equal(failedStderr.ok, false);
    if (!failedStderr.ok) {
      assert.match(failedStderr.message, /exit 7/u);
      assert.match(failedStderr.message, /simulated stderr failure tail/u);
    }

    // Enforces bounded timeout.
    const timedOut = await invokeOmniVoiceSynthesis({
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      env: { ORVLET_AUDIO_PYTHON: audioPy, SPY_HANG: "1", ORVLET_SPEECH_TIMEOUT_MS: "150" },
      request: { text: "Trigger worker timeout." },
    });
    assert.equal(timedOut.ok, false);
    if (!timedOut.ok) {
      assert.match(timedOut.message, /timed out/u);
    }

    // 4. Real orvlet_omni_speech.py rejects missing support_languages cleanly without KeyError.
    const { spawnSync } = await import("node:child_process");
    const fakeSite = join(root, "fake-site");
    await mkdir(join(fakeSite, "mlx_audio/stt"), { recursive: true });
    await writeFile(join(fakeSite, "mlx_audio/__init__.py"), "");
    await writeFile(join(fakeSite, "mlx_audio/stt/__init__.py"), "");
    await writeFile(join(fakeSite, "mlx_audio/stt/utils.py"), "def load_model(*a, **k): raise AssertionError('should not load')\ndef load_audio(*a, **k): return []\n");
    const badCfgDir = join(root, "align-no-langs");
    await mkdir(badCfgDir, { recursive: true });
    await writeFile(join(badCfgDir, "config.json"), "{}");
    const jobFile = join(root, "align-job.json");
    await writeFile(jobFile, JSON.stringify({ modelDir: badCfgDir, wavPath: join(root, "x.wav"), transcript: "hello", language: "English" }));
    const pyWorker = fileURLToPath(new URL("../../desktop/native/train-worker/orvlet_omni_speech.py", import.meta.url));
    const alignRun = spawnSync(
      "/usr/bin/python3",
      ["-I", "-c", `import sys, runpy; sys.path.insert(0, ${JSON.stringify(fakeSite)}); sys.argv = [${JSON.stringify(pyWorker)}, "forced-align", ${JSON.stringify(jobFile)}]; runpy.run_path(${JSON.stringify(pyWorker)}, run_name="__main__")`],
      { encoding: "utf8" },
    );
    assert.notEqual(alignRun.status, 0);
    assert.doesNotMatch(alignRun.stderr, /KeyError/u);
    assert.match(alignRun.stderr, /support_languages/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
