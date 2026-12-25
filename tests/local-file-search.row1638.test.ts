// Run with: pnpm exec tsx --test tests/local-file-search.row1638.test.ts
// specs/local-file-search.md (ledger row 1638): the Local Host service with a FAKE meaning model
// (fixed vectors per image and query) and a fake frame helper: walking and kinds, name / text /
// meaning ranking, video frame times, no meaning model, model change, stop on disable keeping the
// index, deleted files leaving it. The real CLIP run is tests/local-file-search-real.row1638.test.ts.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { localSearchKind, textSnippet } from "../packages/shared/src/local-file-search.ts";
import { createLocalFileSearchService, type LocalSearchMeaningPort } from "../packages/services/src/local-search/localFileSearchService.ts";

const RED = [1, 0, 0];
const CAT = [0, 1, 0];
const DOG = [0, 0, 1];

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-local-search-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = join(root, "library");
  await mkdir(join(library, "photos"), { recursive: true });
  await mkdir(join(library, "notes"), { recursive: true });
  await mkdir(join(library, ".hidden"), { recursive: true });
  await writeFile(join(library, "photos", "IMG_0001.jpg"), "image:red");
  await writeFile(join(library, "photos", "IMG_0002.png"), "image:cat");
  await writeFile(join(library, "clip.mp4"), "video");
  await writeFile(join(library, "notes", "budget-2026.md"), "# Budget\nThe quarterly lighthouse budget covers paint.\n");
  await writeFile(join(library, "notes", "readme.bin"), "not indexed");
  await writeFile(join(library, ".hidden", "secret.txt"), "lighthouse");
  await symlink("/etc", join(library, "outside"));
  // The frame helper: two frames, red at 1 s and dog at 6 s.
  const helper = join(root, "frames.sh");
  await writeFile(
    helper,
    `#!/bin/sh\nout="$4"\nprintf 'image:red' > "$out/f0.jpg"\nprintf 'image:dog' > "$out/f1.jpg"\necho "{\\"ok\\":true,\\"durationSeconds\\":10,\\"frames\\":[{\\"timeSeconds\\":1,\\"path\\":\\"$out/f0.jpg\\"},{\\"timeSeconds\\":6,\\"path\\":\\"$out/f1.jpg\\"}]}"\n`,
  );
  await chmod(helper, 0o755);
  return { root, library, helper };
}

function fakeMeaning(model = "library/clip/_root"): LocalSearchMeaningPort & { calls: number; current: string | null } {
  const port = {
    calls: 0,
    current: model as string | null,
    async model() {
      return port.current ? { model: port.current } : { unavailable: "No image-text (CLIP) model is chosen." };
    },
    async embed(_model: string, inputs: Parameters<LocalSearchMeaningPort["embed"]>[1]) {
      port.calls += 1;
      return {
        identity: "sha256:fixture",
        vectors: inputs.map((input) => {
          const content = input.type === "text" ? input.text : Buffer.from(input.bytes).toString();
          if (/red|apple/u.test(content)) return RED;
          if (/cat/u.test(content)) return CAT;
          if (/dog/u.test(content)) return DOG;
          return [0, 0, 0];
        }),
      };
    },
  };
  return port;
}

test("kinds and snippets", () => {
  assert.equal(localSearchKind("a.JPG"), "image");
  assert.equal(localSearchKind("b.mov"), "video");
  assert.equal(localSearchKind("c.docx"), "document");
  assert.equal(localSearchKind("d.bin"), undefined);
  assert.equal(textSnippet("one\ntwo lighthouse three\nfour", "LIGHTHOUSE"), "two lighthouse three");
});

test("name, exact text and meaning, with the video's best frame time", async (t) => {
  const f = await fixture(t);
  const meaning = fakeMeaning();
  const service = createLocalFileSearchService({ directory: join(f.root, "data"), meaning, frameHelperPath: async () => f.helper });
  const status = await service.setLocalSearchSettings({ enabled: true, folders: [f.library] });
  assert.equal(status.settings.enabled, true);
  await service.idle();
  const after = await service.getLocalSearchStatus();
  assert.deepEqual(after.files, { document: 1, image: 2, video: 1, audio: 0 }, "hidden folders, symlinks out and unknown types are skipped");
  assert.equal(after.withMeaning, 3);
  assert.equal((await stat(join(f.root, "data", "index.json"))).mode & 0o777, 0o600);

  const byName = await service.searchLocalFiles({ query: "budget 2026" });
  assert.deepEqual(byName.results.map((result) => [result.name, result.matchedBy]), [["budget-2026.md", ["name"]]]);
  const byText = await service.searchLocalFiles({ query: "quarterly lighthouse" });
  assert.deepEqual(byText.results.map((result) => [result.name, result.matchedBy, result.snippet]), [["budget-2026.md", ["text"], "The quarterly lighthouse budget covers paint."]]);

  const dog = await service.searchLocalFiles({ query: "a dog in the park" });
  assert.equal(dog.meaningUsed, true);
  assert.deepEqual(dog.results.map((result) => [result.name, result.matchedBy, result.frameTimeSeconds]), [["clip.mp4", ["meaning"], 6]]);
  const red = await service.searchLocalFiles({ query: "a red apple" });
  assert.deepEqual(red.results.map((result) => [result.name, result.frameTimeSeconds ?? null]).sort(), [["IMG_0001.jpg", null], ["clip.mp4", 1]].sort());
  assert.equal(service.isSearchResult(join(await (await import("node:fs/promises")).realpath(f.library), "photos", "IMG_0001.jpg")), true);
  assert.equal(service.isSearchResult("/etc/passwd"), false);

  // Unchanged files are not embedded again.
  const before = meaning.calls;
  await service.reindexLocalSearch();
  await service.idle();
  assert.equal(meaning.calls, before);
});

test("without a meaning model, name and text still work and the reason is given", async (t) => {
  const f = await fixture(t);
  const meaning = fakeMeaning();
  meaning.current = null;
  const service = createLocalFileSearchService({ directory: join(f.root, "data"), meaning, frameHelperPath: async () => f.helper });
  await service.setLocalSearchSettings({ enabled: true, folders: [f.library] });
  await service.idle();
  const status = await service.getLocalSearchStatus();
  assert.equal(status.meaning.available, false);
  assert.match(status.meaning.reason ?? "", /No image-text \(CLIP\) model/u);
  assert.equal(meaning.calls, 0);
  assert.deepEqual((await service.searchLocalFiles({ query: "IMG_0002" })).results.map((result) => result.name), ["IMG_0002.png"]);
  const text = await service.searchLocalFiles({ query: "lighthouse" });
  assert.deepEqual(text.results.map((result) => result.name), ["budget-2026.md"], "hidden files are never indexed");
  assert.equal(text.meaningUsed, false);
  // The model comes back: the next pass adds meaning vectors to unchanged files.
  meaning.current = "library/clip/_root";
  await service.reindexLocalSearch();
  await service.idle();
  assert.equal((await service.getLocalSearchStatus()).withMeaning, 3);
});

test("turning indexing off stops the pass and keeps the index; deleted files leave it", async (t) => {
  const f = await fixture(t);
  const data = join(f.root, "data");
  const fast = createLocalFileSearchService({ directory: data, meaning: fakeMeaning(), frameHelperPath: async () => f.helper });
  await fast.setLocalSearchSettings({ enabled: true, folders: [f.library] });
  await fast.idle();
  fast.dispose();
  const built = JSON.parse(await readFile(join(data, "index.json"), "utf8")) as { entries: unknown[] };
  assert.equal(built.entries.length, 4);

  // A changed video must be embedded again; that pass is slow and is stopped by turning indexing off.
  await writeFile(join(f.library, "clip.mp4"), "video changed");
  let release: (() => void) | undefined;
  const meaning = fakeMeaning();
  const slow: LocalSearchMeaningPort = {
    model: meaning.model,
    async embed(model, inputs, signal) {
      // Only image work is slow; a search query is answered at once.
      if (inputs.every((input) => input.type === "text")) return await meaning.embed(model, inputs);
      await new Promise<void>((resolve) => {
        release = resolve;
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return await meaning.embed(model, inputs);
    },
  };
  const service = createLocalFileSearchService({ directory: data, meaning: slow, frameHelperPath: async () => f.helper });
  await service.reindexLocalSearch();
  await service.setLocalSearchSettings({ enabled: true, folders: [f.library] });
  for (let i = 0; i < 300 && !release; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(release, "the slow pass reached the meaning model");
  const stopped = await service.setLocalSearchSettings({ enabled: false, folders: [f.library] });
  assert.equal(stopped.indexing, false);
  assert.equal(stopped.lastPass?.stopped, true);
  const kept = JSON.parse(await readFile(join(data, "index.json"), "utf8")) as { entries: unknown[] };
  assert.equal(kept.entries.length, 4, "the index stays after turning indexing off");
  assert.deepEqual((await service.searchLocalFiles({ query: "budget" })).results.map((result) => result.name), ["budget-2026.md"]);
  service.dispose();

  const again = createLocalFileSearchService({ directory: data, meaning: fakeMeaning(), frameHelperPath: async () => f.helper });
  await again.setLocalSearchSettings({ enabled: true, folders: [f.library] });
  await again.idle();
  await rm(join(f.library, "clip.mp4"));
  await again.reindexLocalSearch();
  await again.idle();
  assert.deepEqual((await again.getLocalSearchStatus()).files, { document: 1, image: 2, video: 0, audio: 0 });
  await assert.rejects(again.setLocalSearchSettings({ enabled: true, folders: [join(f.library, "missing")] }), /is not a folder/u);
  await again.deleteLocalSearchIndex();
  assert.deepEqual((await again.getLocalSearchStatus()).files, { document: 0, image: 0, video: 0, audio: 0 });
});
