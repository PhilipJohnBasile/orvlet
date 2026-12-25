// Opt-in real run for ledger row 1638 (specs/local-file-search.md). Needs a built Orvlet Engine, a
// local CLIP checkpoint folder and the built PDF text / frame helper:
//   ORVLET_ROW1638_REAL=1 ORVLET_ROW1638_ENGINE=<orvlet-engine> ORVLET_ROW1638_CLIP=<model dir> \
//   ORVLET_ROW1638_LIBRARY=<folder of photos, a video and notes> ORVLET_ROW1638_OUTPUT=<dir> \
//   pnpm exec tsx --test tests/local-file-search-real.row1638.test.ts
// The library used for the receipt: three licensed photos with meaningless names (apple, cat,
// bicycle), a 10 s video whose first half shows the Eiffel Tower and second half a dog, and two
// text notes. The engine runs on loopback with its own token; nothing is fetched.
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { createLocalFileSearchService, type LocalSearchMeaningPort } from "../packages/services/src/local-search/localFileSearchService.ts";

const enabled = process.env.ORVLET_ROW1638_REAL === "1";
const MODEL = "library/clip/_root";
const root = new URL("..", import.meta.url).pathname;
const helper = join(root, "packages/desktop/resources/pdf-text/orvlet-pdf-text");

test("real CLIP meaning search over photos, video frames and notes", { skip: !enabled, timeout: 900_000 }, async () => {
  const engineBinary = process.env.ORVLET_ROW1638_ENGINE!;
  const clipDir = process.env.ORVLET_ROW1638_CLIP!;
  const output = process.env.ORVLET_ROW1638_OUTPUT ?? (await mkdtemp(join(tmpdir(), "orvlet-row1638-out-")));
  await mkdir(output, { recursive: true });
  const work = await mkdtemp(join(tmpdir(), "orvlet-row1638-"));
  const library = join(work, "library");
  await cp(process.env.ORVLET_ROW1638_LIBRARY!, library, { recursive: true });
  const hash = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex");
  const receipt: Record<string, unknown> = {
    row: 1638,
    startedAt: new Date().toISOString(),
    engine: { path: engineBinary, sha256: await hash(engineBinary) },
    clip: { path: clipDir, files: Object.fromEntries(await Promise.all((await readdir(clipDir)).sort().map(async (name) => [name, await hash(join(clipDir, name))]))) },
    helper: { path: helper, sha256: await hash(helper) },
    checks: [] as string[],
    queries: {} as Record<string, unknown>,
  };
  const check = (text: string) => {
    (receipt.checks as string[]).push(text);
    console.log(`PASS ${text}`);
  };

  // ── The Orvlet Engine with the CLIP folder as its embedding model ──
  const token = randomBytes(32).toString("hex");
  const child: ChildProcessWithoutNullStreams = spawn(engineBinary, [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: work } });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-20_000)));
  const pending = new Map<string, (value: unknown) => void>();
  const ready = new Promise<{ port: number }>((resolve, reject) => {
    let tail = "";
    const timer = setTimeout(() => reject(new Error(`Engine ready timed out: ${stderr}`)), 60_000);
    child.stdout.on("data", (chunk) => {
      tail += chunk;
      for (let end; (end = tail.indexOf("\n")) >= 0; ) {
        const line = tail.slice(0, end);
        tail = tail.slice(end + 1);
        if (!line) continue;
        const message = JSON.parse(line) as { type: string; port?: number; id?: string; ok?: boolean; result?: unknown };
        if (message.type === "ready") {
          clearTimeout(timer);
          resolve({ port: message.port! });
        }
        if (message.type === "response" && message.id && pending.has(message.id)) {
          pending.get(message.id)!(message.result);
          pending.delete(message.id);
        }
      }
    });
    child.once("exit", (code) => reject(new Error(`Engine exited ${code}: ${stderr}`)));
  });
  child.stdin.write(
    JSON.stringify({ type: "hello", protocol: 1, token, options: { home: work, stateDirectory: join(work, "state"), idleUnloadSeconds: 0, promptReuse: true, embeddingModel: MODEL, libraryFolders: [{ id: "clip", path: clipDir }] } }) + "\n",
  );
  const { port } = await ready;
  const command = (method: string, params: unknown) =>
    new Promise((resolve) => {
      const id = randomUUID();
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
    });
  await command("listModels", { refresh: true });
  const media = createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, token }) as never });
  const meaning: LocalSearchMeaningPort = {
    model: async () => ({ model: MODEL }),
    embed: (model, inputs, signal) => media.multimodalEmbed(model, inputs, signal ? { signal } : {}),
  };
  try {
    const data = join(work, "data");
    const service = createLocalFileSearchService({ directory: data, meaning, frameHelperPath: async () => helper });
    const started = Date.now();
    await service.setLocalSearchSettings({ enabled: true, folders: [library] });
    await service.idle();
    const status = await service.getLocalSearchStatus();
    receipt.index = { status, milliseconds: Date.now() - started };
    assert.deepEqual(status.files, { document: 2, image: 3, video: 1, audio: 0 });
    assert.equal(status.withMeaning, 4, "three photos and the video have CLIP vectors");
    assert.equal(status.lastPass?.errors, 0);
    check(`Indexed 2 notes, 3 photos and 1 video with the real CLIP model in ${Date.now() - started} ms (4 with meaning vectors)`);

    const meaningTop = async (query: string) => {
      const response = await service.searchLocalFiles({ query });
      const ranked = response.results.filter((result) => result.matchedBy.includes("meaning"));
      (receipt.queries as Record<string, unknown>)[query] = ranked.map((result) => ({ name: result.name, score: result.score, frameTimeSeconds: result.frameTimeSeconds }));
      assert.equal(response.meaningUsed, true);
      return ranked;
    };
    const apple = await meaningTop("a photo of a red apple");
    assert.equal(apple[0]?.name, "IMG_0001.jpg", JSON.stringify(apple));
    const cat = await meaningTop("a photo of a cat");
    assert.equal(cat[0]?.name, "IMG_0002.jpg", JSON.stringify(cat));
    const bicycle = await meaningTop("a photo of a bicycle");
    assert.equal(bicycle[0]?.name, "IMG_0003.jpg", JSON.stringify(bicycle));
    check(`Meaning queries return the matching photo first: apple → IMG_0001.jpg (${apple[0]!.score!.toFixed(3)}), cat → IMG_0002.jpg (${cat[0]!.score!.toFixed(3)}), bicycle → IMG_0003.jpg (${bicycle[0]!.score!.toFixed(3)})`);
    const dog = await meaningTop("a photo of a dog");
    assert.equal(dog[0]?.name, "holiday.mp4", JSON.stringify(dog));
    assert.ok(dog[0]!.frameTimeSeconds! >= 5 && dog[0]!.frameTimeSeconds! <= 10, `dog frame at ${dog[0]!.frameTimeSeconds}`);
    const tower = await meaningTop("a photo of the Eiffel Tower");
    assert.equal(tower[0]?.name, "holiday.mp4", JSON.stringify(tower));
    assert.ok(tower[0]!.frameTimeSeconds! < 5, `tower frame at ${tower[0]!.frameTimeSeconds}`);
    check(`The video is found by meaning at the right frame: dog → ${dog[0]!.frameTimeSeconds} s (second scene), Eiffel Tower → ${tower[0]!.frameTimeSeconds} s (first scene)`);

    // ── Without the meaning model ──
    service.dispose();
    const plain = createLocalFileSearchService({ directory: data, meaning: { model: async () => ({ unavailable: "The meaning model was removed." }), embed: async () => { throw new Error("not used"); } }, frameHelperPath: async () => helper });
    const byName = await plain.searchLocalFiles({ query: "IMG_0003" });
    assert.deepEqual(byName.results.map((result) => [result.name, result.matchedBy]), [["IMG_0003.jpg", ["name"]]]);
    const byText = await plain.searchLocalFiles({ query: "bake sale" });
    assert.deepEqual(byText.results.map((result) => [result.name, result.matchedBy]), [["minutes.txt", ["text"]]]);
    assert.equal(byText.meaningUsed, false);
    assert.equal(byText.meaningReason, "The meaning model was removed.");
    check("With the meaning model removed, a filename query (IMG_0003) and an exact-text query (bake sale) still return the right files");

    // ── Turning indexing off stops a pass without deleting the index ──
    const later = new Date(Date.now() + 5_000);
    await utimes(join(library, "clips", "holiday.mp4"), later, later);
    const again = createLocalFileSearchService({ directory: data, meaning, frameHelperPath: async () => helper });
    await again.reindexLocalSearch();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const stopped = await again.setLocalSearchSettings({ enabled: false, folders: [library] });
    assert.equal(stopped.indexing, false);
    assert.equal(stopped.lastPass?.stopped, true, "the pass was stopped");
    assert.deepEqual(stopped.files, { document: 2, image: 3, video: 1, audio: 0 }, "the index is kept");
    assert.equal((await again.searchLocalFiles({ query: "IMG_0001" })).results[0]?.name, "IMG_0001.jpg");
    check("Turning indexing off during a pass stopped it; the index kept all 6 files and search still answers");
    again.dispose();
    plain.dispose();
  } finally {
    child.kill("SIGKILL");
    receipt.finishedAt = new Date().toISOString();
    await writeFile(join(output, "real-run.json"), JSON.stringify(receipt, null, 2) + "\n");
    await rm(work, { recursive: true, force: true });
  }
});
