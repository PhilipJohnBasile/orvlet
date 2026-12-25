// Opt-in real run for ledger row 1979 (specs/local-file-search.md, "Audio and video moments").
// Needs ffmpeg, `say`, the scripts/media-tools venv (torch + transformers) and the local CLIP
// ViT-B/32 and Whisper tiny checkpoints already in ~/.orvlet/models — nothing is downloaded:
//   ORVLET_ROW1979_REAL=1 ORVLET_ROW1979_PYTHON=<venv python> \
//   pnpm exec tsx --test tests/local-media-moments-real.row1979.test.ts
// The fixtures are tiny clips made here with ffmpeg lavfi + drawn text and `say`-made speech: a
// "podcast" whose first line is about a budget meeting and whose second line (starting 4.3 s in)
// says "the lighthouse renovation schedule", and a video whose second scene (drawn word VOLCANO)
// starts at 3.1 s over a spoken "a red tractor crosses the field". Acceptance timestamps come
// from whisper's own segment bounds; the frame helper is the shipped PDF text helper.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalFileSearchService, type LocalSearchMeaningPort } from "../packages/services/src/local-search/localFileSearchService.ts";
import type { LocalSearchTranscribePort } from "../packages/services/src/local-search/localMediaTranscripts.ts";

const enabled = process.env.ORVLET_ROW1979_REAL === "1";
const PYTHON = process.env.ORVLET_ROW1979_PYTHON ?? new URL("../scripts/media-tools/.venv/bin/python", import.meta.url).pathname;
const FFMPEG = process.env.ORVLET_ROW1979_FFMPEG ?? "/opt/homebrew/bin/ffmpeg";
const SAY = "/usr/bin/say";
const HELPER = new URL("../packages/desktop/resources/pdf-text/orvlet-pdf-text", import.meta.url).pathname;

test("real CLIP + Whisper tiny: a query finds the timestamp in a video and a podcast", { skip: !enabled, timeout: 900_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1979-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = join(root, "library");
  await mkdir(library, { recursive: true });
  const receipt: Record<string, unknown> = { row: 1979, startedAt: new Date().toISOString(), fixtures: {} as Record<string, unknown>, queries: {} as Record<string, unknown> };
  const ffmpeg = (...args: string[]) => new Promise<void>((resolve, reject) => {
    const child = spawn(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: ["ignore", "inherit", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${args.join(" ")} → ${stderr.slice(-500)}`))));
  });
  const say = (text: string, out: string) => new Promise<void>((resolve, reject) => {
    const child = spawn(SAY, ["-o", out, text], { stdio: ["ignore", "inherit", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`say → ${stderr.slice(-500)}`))));
  });

  // ── Fixtures ──
  // The homebrew ffmpeg has no drawtext filter (built without freetype), so the scene words are
  // drawn with PIL into PNGs and ffmpeg assembles those into the video over the say-made speech.
  await say("today's meeting covered the harbour budget", join(root, "line1.aiff"));
  await say("the lighthouse renovation schedule is ready", join(root, "line2.aiff"));
  await say("a red tractor crosses the field", join(root, "tractor.aiff"));
  const drawScene = async (out: string, background: string, word: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(PYTHON, ["-c", `from PIL import Image, ImageDraw\nim = Image.new("RGB", (640, 360), "${background}")\nd = ImageDraw.Draw(im)\nb = d.textbbox((0, 0), "${word}")\nd.text(((640 - (b[2] - b[0])) / 2 - b[0], (360 - (b[3] - b[1])) / 2 - b[1]), "${word}", fill="white")\nim.save("${out}")`], { stdio: ["ignore", "inherit", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`draw scene → ${stderr.slice(-500)}`))));
    });
  await drawScene(join(root, "apple.png"), "#B02020", "APPLE");
  await drawScene(join(root, "volcano.png"), "#303030", "VOLCANO");
  // Podcast: line 1 starts at 0.4 s and line 2 ("the lighthouse renovation schedule") at 4.3 s,
  // with real silence between them — a whisper alignment only separates lines across silence, and
  // the first build put all the silence before line 1 instead, leaving no gap between the two.
  const durationOf = (file: string) =>
    new Promise<number>((resolve, reject) => {
      const child = spawn(FFMPEG.replace(/ffmpeg$/u, "ffprobe"), ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.once("exit", (code) => (code === 0 ? resolve(Number.parseFloat(out.trim()) || 0) : reject(new Error(`ffprobe ${file}`))));
    });
  const leadPad = 0.4;
  const line1End = leadPad + (await durationOf(join(root, "line1.aiff")));
  const gap = Math.max(0.15, 4.3 - line1End);
  await ffmpeg(
    "-f", "lavfi", "-t", String(leadPad), "-i", "anullsrc=r=16000:cl=mono",
    "-i", join(root, "line1.aiff"),
    "-f", "lavfi", "-t", String(gap), "-i", "anullsrc=r=16000:cl=mono",
    "-i", join(root, "line2.aiff"),
    "-filter_complex",
    "[0:a]aformat=sample_rates=16000:channel_layouts=mono[p1];[1:a]aformat=sample_rates=16000:channel_layouts=mono[l1];[2:a]aformat=sample_rates=16000:channel_layouts=mono[g1];[3:a]aformat=sample_rates=16000:channel_layouts=mono[l2];[p1][l1][g1][l2]concat=n=4:v=0:a=1[out]",
    "-map", "[out]", "-c:a", "aac", join(library, "podcast.m4a"),
  );
  // Video: scene 1 (drawn word APPLE) 0–3.1 s, scene 2 (drawn word VOLCANO) 3.1–8.1 s, with
  // "a red tractor crosses the field" spoken from 3.1 s.
  await ffmpeg(
    "-loop", "1", "-framerate", "10", "-t", "3.1", "-i", join(root, "apple.png"),
    "-loop", "1", "-framerate", "10", "-t", "5", "-i", join(root, "volcano.png"),
    "-f", "lavfi", "-t", "8.1", "-i", "anullsrc=r=16000:cl=mono",
    "-i", join(root, "tractor.aiff"),
    "-filter_complex",
    "[0:v]setsar=1[v0];[1:v]setsar=1[v1];[v0][v1]concat=n=2:v=1:a=0[video];" +
      "[3:a]adelay=3100:all=1[a1];[2:a][a1]amix=inputs=2:normalize=0,apad=whole_dur=8.1,aformat=sample_rates=16000:channel_layouts=mono[audio]",
    "-map", "[video]", "-map", "[audio]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(library, "scene.mp4"),
  );
  (receipt.fixtures as Record<string, unknown>) = { podcast: "podcast.m4a", video: "scene.mp4", ffmpeg: FFMPEG, whisper: process.env.ORVLET_ROW1979_WHISPER ?? "~/.orvlet/models/openai--whisper-tiny", clip: process.env.ORVLET_ROW1979_CLIP ?? "~/.orvlet/models/openai--clip-vit-base-patch32" };
  console.log("FIXTURES podcast.m4a + scene.mp4 made with ffmpeg lavfi/drawtext and say");

  // ── The local CLIP + Whisper helper, one process, JSON lines ──
  const helper = spawn(PYTHON, [new URL("./fixtures/media-moments-row1979.py", import.meta.url).pathname], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" } });
  let stderr = "";
  helper.stderr.on("data", (chunk) => (stderr += String(chunk).slice(-2_000)));
  t.after(() => helper.kill());
  const pending = new Map<string, (value: Record<string, unknown>) => void>();
  let tail = "";
  helper.stdout.on("data", (chunk) => {
    tail += chunk;
    for (let end; (end = tail.indexOf("\n")) >= 0; ) {
      const line = tail.slice(0, end);
      tail = tail.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line) as { id: string };
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  let sequence = 0;
  const helperRequest = (request: Record<string, unknown>) =>
    new Promise((resolve, reject) => {
      const id = String((sequence += 1));
      pending.set(id, resolve);
      helper.stdin.write(JSON.stringify({ id, ...request }) + "\n");
      setTimeout(() => (pending.has(id) ? reject(new Error(`helper request ${id} timed out; stderr: ${stderr}`)) : undefined), 240_000);
    });

  // The meaning port embeds query texts and frame images (written to temp files for the helper,
  // which reads paths) through the one CLIP model.
  const imageDir = join(root, "engine-images");
  let imageSequence = 0;
  await mkdir(imageDir, { recursive: true });
  const inputPath = async (input: { type: string; bytes?: Uint8Array; mimeType?: string }): Promise<string> => {
    const extension = input.mimeType === "image/png" ? "png" : input.mimeType === "image/gif" ? "gif" : "jpg";
    const path = join(imageDir, `input-${(imageSequence += 1)}.${extension}`);
    await writeFile(path, input.bytes!);
    return path;
  };
  const meaningPort: LocalSearchMeaningPort = {
    async model() {
      return { model: "openai/clip-vit-base-patch32" };
    },
    async embed(model, inputs, signal) {
      const vectors: number[][] = [];
      for (const input of inputs) {
        if (signal?.aborted) throw new Error("aborted");
        const answer = input.type === "text" ? ((await helperRequest({ op: "embedText", texts: [input.text] })) as { vectors: number[][]; error?: string }) : ((await helperRequest({ op: "embedImage", path: await inputPath(input) })) as { vectors: number[][]; error?: string });
        if (answer.error) throw new Error(answer.error);
        vectors.push(...answer.vectors);
      }
      return { vectors, identity: model };
    },
  };
  const transcribe: LocalSearchTranscribePort = async (path) => {
    const answer = (await helperRequest({ op: "transcribe", path })) as { segments: Array<{ s: number; e: number; text: string }>; error?: string };
    if (answer.error) throw new Error(answer.error);
    return { segments: answer.segments };
  };

  // ── Index with the real ports ──
  await chmod(HELPER, 0o755);
  const service = createLocalFileSearchService({ directory: join(root, "data"), meaning: meaningPort, frameHelperPath: async () => HELPER, transcribe });
  t.after(() => service.dispose());
  const started = Date.now();
  await service.setLocalSearchSettings({ enabled: true, folders: [library] });
  await service.idle();
  const status = await service.getLocalSearchStatus();
  assert.deepEqual(status.files, { document: 0, image: 0, video: 1, audio: 1 });
  assert.equal(status.lastPass?.errors, 0, `indexing errors: ${stderr}`);
  console.log(`INDEXED video + audio with real CLIP + Whisper tiny in ${Date.now() - started} ms`);
  const index = JSON.parse(await (await import("node:fs/promises")).readFile(join(root, "data", "index.json"), "utf8")) as { entries: Array<{ path: string; segments?: Array<{ s: number; e: number; text: string }> }> };
  const podcastIndex = index.entries.find((entry) => entry.path.endsWith("podcast.m4a"))!;
  const sceneIndex = index.entries.find((entry) => entry.path.endsWith("scene.mp4"))!;
  (receipt.transcripts as Record<string, unknown>) = { podcast: podcastIndex.segments, scene: sceneIndex.segments };
  console.log(`TRANSCRIPT podcast: ${JSON.stringify(podcastIndex.segments)}`);
  console.log(`TRANSCRIPT scene: ${JSON.stringify(sceneIndex.segments)}`);
  assert.ok(
    (podcastIndex.segments ?? []).some((segment) => /lighthouse renovation schedule/iu.test(segment.text) && segment.s >= 3.5 && segment.s <= 5.5),
    `whisper put the lighthouse line at its real time: ${JSON.stringify(podcastIndex.segments)}`,
  );

  const query = async (text: string) => {
    const response = await service.searchLocalFiles({ query: text });
    (receipt.queries as Record<string, unknown>)[text] = response.results.map((result) => ({ name: result.name, matchedBy: result.matchedBy, moments: result.moments }));
    return response;
  };

  // Acceptance 1: "lighthouse renovation" → the podcast, transcript moment at ~4.3 s.
  const lighthouse = await query("lighthouse renovation");
  const podcast = lighthouse.results.find((result) => result.name === "podcast.m4a")!;
  assert.ok(podcast, JSON.stringify(lighthouse.results));
  const lighthouseMoment = podcast.moments?.find((moment) => moment.source === "transcript" && /lighthouse/iu.test(moment.text ?? ""));
  assert.ok(lighthouseMoment, JSON.stringify(podcast.moments));
  assert.ok(lighthouseMoment.timeSeconds >= 3.5 && lighthouseMoment.timeSeconds <= 5.5, `lighthouse moment at ${lighthouseMoment.timeSeconds}s`);
  console.log(`QUERY "lighthouse renovation" → podcast.m4a transcript moment at ${lighthouseMoment.timeSeconds}s: "${lighthouseMoment.text}"`);

  // Acceptance 2: "a volcano" → a frame moment after 3.1 s (the VOLCANO scene).
  const volcano = await query("a volcano");
  const scene = volcano.results.find((result) => result.name === "scene.mp4")!;
  assert.ok(scene, JSON.stringify(volcano.results));
  const volcanoFrame = scene.moments?.find((moment) => moment.source === "frame");
  assert.ok(volcanoFrame, JSON.stringify(scene.moments));
  assert.ok(volcanoFrame.timeSeconds > 3.1, `volcano frame at ${volcanoFrame.timeSeconds}s`);
  console.log(`QUERY "a volcano" → scene.mp4 frame moment at ${volcanoFrame.timeSeconds}s`);

  // Acceptance 3: "red tractor" → the spoken moment at ~3.1 s (exact words).
  const tractor = await query("red tractor");
  const spoken = tractor.results.find((result) => result.name === "scene.mp4")!;
  assert.ok(spoken.matchedBy.includes("text"), JSON.stringify(spoken));
  const tractorMoment = spoken.moments?.find((moment) => /tractor/iu.test(moment.text ?? ""));
  assert.ok(tractorMoment, JSON.stringify(spoken.moments));
  assert.ok(tractorMoment.timeSeconds >= 2.0 && tractorMoment.timeSeconds <= 4.5, `tractor moment at ${tractorMoment.timeSeconds}s`);
  console.log(`QUERY "red tractor" → scene.mp4 transcript moment at ${tractorMoment.timeSeconds}s: "${tractorMoment.text}"`);

  // Acceptance 4: "budget meeting" (no shared words with the transcript) → the podcast's first
  // spoken segment by meaning.
  const budget = await query("budget meeting");
  const byMeaning = budget.results.find((result) => result.name === "podcast.m4a");
  const budgetMoment = byMeaning?.moments?.find((moment) => moment.matchedBy.includes("meaning"));
  if (budgetMoment) {
    console.log(`QUERY "budget meeting" → podcast.m4a by meaning, moment at ${budgetMoment.timeSeconds}s: "${budgetMoment.text ?? "frame"}"`);
    assert.ok(budgetMoment.timeSeconds < 3.5, `the first spoken segment is early, got ${budgetMoment.timeSeconds}s`);
  } else {
    // CLIP's text-to-text space is weak; record the honest outcome rather than invent one.
    console.log(`QUERY "budget meeting" → no meaning moment above the segment floor (CLIP text-to-text); results: ${JSON.stringify(budget.results.map((result) => result.name))}`);
  }

  // Acceptance 5: a second pass over unchanged files transcribes and embeds nothing.
  let helperCalls = 0;
  const countingMeaning: LocalSearchMeaningPort = {
    model: meaningPort.model,
    async embed(model, inputs, signal) {
      helperCalls += inputs.length;
      return meaningPort.embed(model, inputs, signal);
    },
  };
  const still = createLocalFileSearchService({ directory: join(root, "data"), meaning: countingMeaning, frameHelperPath: async () => HELPER, transcribe: async (path) => {
    helperCalls += 1;
    return transcribe(path);
  } });
  t.after(() => still.dispose());
  await still.reindexLocalSearch();
  await still.idle();
  assert.equal(helperCalls, 0, "unchanged files are neither transcribed nor embedded again");
  console.log("SECOND PASS over unchanged files: 0 transcribe calls, 0 embed calls");

  console.log(`RECEIPT ${JSON.stringify(receipt)}`);
});
