// Run with: pnpm exec tsx --test tests/artifact-encryption.test.ts
// Artifact and review encryption (specs/encrypted-storage.md, "Artifact and review encryption"):
// the Host's artifact version store and review comments are encrypted with their own user-controlled
// key, selected scope by scope, opened only by their own store, locked without the key, rotated,
// converted back, and resumed after the converter process is killed. The credential store uses the
// OS-encryption test double of tests/fixtures/encrypted-storage-harness.ts: no Keychain is touched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createArtifactStore } from "../packages/services/src/artifacts/artifactStore.ts";
import { createReviewCommentStore } from "../packages/services/src/reviewComments/reviewCommentStore.ts";
import { createRendererCredentialService } from "../packages/services/src/credential/credentialService.ts";
import { createRendererEncryptedStorageService } from "../packages/services/src/encryptedStorage/encryptedStorageService.ts";
import {
  ARTIFACT_KEYRING_CREDENTIAL,
  ArtifactStorageLockedError,
  artifactFileAad,
  escapeArtifactPlaintext,
  generateArtifactKey,
  openStoredArtifactFile,
  parseArtifactKeyring,
  plaintextArtifactCipher,
  sealArtifactFile,
  sealedArtifactFileKeyId,
  serializeArtifactKeyring,
  storedArtifactFileKind,
} from "../packages/services/src/encryptedStorage/artifactEnvelope.ts";
import { createHarnessService } from "./fixtures/encrypted-storage-harness.ts";

const MARKER = "quokkaplasma";
const OS_KEY = randomBytes(32).toString("hex");
const CHILD = join(import.meta.dirname, "fixtures", "artifact-encryption-child.ts");
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from(`thumbnail ${MARKER}`)]);
const ANCHOR = { kind: "code" as const, path: "src/a.ts", startLine: 1, endLine: 1, code: `const ${MARKER} = 1;` };
const BOTH = { artifacts: true, reviewComments: true };

function open(root: string, osKey = OS_KEY, extra: Parameters<typeof createHarnessService>[2] = {}) {
  const harness = createHarnessService(root, osKey, extra);
  const artifactsRoot = join(harness.paths.dataRoot, "artifacts", "v1");
  const reviewsRoot = join(harness.paths.dataRoot, "review-comments", "v1");
  return {
    ...harness,
    artifactsRoot,
    reviewsRoot,
    artifacts: createArtifactStore({ rootDir: artifactsRoot, cipher: harness.service.artifactCipher("artifacts") }),
    reviews: createReviewCommentStore({ rootDir: reviewsRoot, cipher: harness.service.artifactCipher("reviewComments") }),
  };
}
type Env = ReturnType<typeof open>;

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-artifact-encryption-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Every regular file under `dir` (lock folders skipped). */
async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !entry.name.endsWith(".lock")) out.push(...(await filesUnder(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out.sort();
}

async function plaintextHits(dirs: string[], marker = MARKER): Promise<string[]> {
  const hits: string[] = [];
  for (const dir of dirs) {
    for (const path of await filesUnder(dir)) if ((await readFile(path)).includes(marker)) hits.push(path);
  }
  return hits;
}

async function keyIdsOnDisk(dirs: string[]): Promise<{ sealed: Set<string>; plain: number }> {
  const sealed = new Set<string>();
  let plain = 0;
  for (const dir of dirs) {
    for (const path of await filesUnder(dir)) {
      const bytes = await readFile(path);
      if (storedArtifactFileKind(bytes) === "sealed") sealed.add(sealedArtifactFileKeyId(bytes)!);
      else plain += 1;
    }
  }
  return { sealed, plain };
}

async function temporaryFiles(dirs: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const dir of dirs) {
    for (const path of await filesUnder(dir)) if (/\.orvart-tmp-|\.[0-9a-f-]{36}\.tmp$/u.test(path)) out.push(path);
  }
  return out;
}

/** Two tasks with versions, assets, a thumbnail, live data, set-aside copies, stale temp files and comments. */
async function seed(env: Env, root: string) {
  const work = join(root, "workspace");
  await mkdir(join(work, "img"), { recursive: true });
  const page = join(work, "report.html");
  await writeFile(join(work, "img", "logo.svg"), `<svg><text>${MARKER} logo</text></svg>`);
  await writeFile(page, `<h1>${MARKER} v1</h1><img src="img/logo.svg">`);
  const v1 = await env.artifacts.captureVersion({ taskId: "task_a", path: page });
  await writeFile(page, `<h1>${MARKER} v2</h1><img src="img/logo.svg">`);
  const v2 = await env.artifacts.captureVersion({ taskId: "task_a", path: page });
  const artifactId = v1.artifact.artifactId;
  await env.artifacts.setThumbnail({ taskId: "task_a", artifactId, pngBase64: PNG.toString("base64") });
  await env.artifacts.setStarred({ taskId: "task_a", artifactId, starred: true });
  await env.artifacts.liveArtifactState({ taskId: "task_a", artifactId, operation: { kind: "set", key: "notes", value: MARKER } });
  const other = join(work, "other.md");
  await writeFile(other, `# ${MARKER} other task`);
  const b = await env.artifacts.captureVersion({ taskId: "task_b", path: other });
  await env.reviews.add({ taskId: "task_a", anchor: ANCHOR, body: `Rename ${MARKER}` });
  await env.reviews.add({ taskId: "task_b", anchor: ANCHOR, body: `Other ${MARKER}` });
  // A set-aside copy and leftovers of interrupted writes from earlier runs.
  await writeFile(join(env.artifactsRoot, "task_a", "index.json.corrupt-123"), `{"note":"${MARKER}"`);
  await writeFile(join(env.reviewsRoot, "task_a.json.corrupt-77"), `{"note":"${MARKER}"`);
  await writeFile(join(env.artifactsRoot, "task_a", "objects", "deadbeef.orvart-tmp-1-x"), MARKER);
  await writeFile(join(env.reviewsRoot, `task_a.json.${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}.tmp`), MARKER);
  return { page, artifactId, v1: v1.version.hash, v2: v2.version.hash, otherId: b.artifact.artifactId, otherHash: b.version.hash };
}

async function readAll(env: Env, ids: Awaited<ReturnType<typeof seed>>) {
  const [artifact] = await env.artifacts.listArtifacts({ taskId: "task_a" });
  const v1 = await env.artifacts.readVersion({ taskId: "task_a", artifactId: ids.artifactId, versionHash: ids.v1 });
  const thumbnail = await env.artifacts.readThumbnail({ taskId: "task_a", artifactId: ids.artifactId });
  const live = await env.artifacts.liveArtifactState({ taskId: "task_a", artifactId: ids.artifactId, operation: { kind: "get", key: "notes" } });
  const comments = await env.reviews.list({ taskId: "task_a" });
  const entry = v1.files.find((file) => file.path === v1.entry)!;
  return {
    title: artifact?.title,
    starred: artifact?.starred,
    entryText: Buffer.from(entry.dataBase64, "base64").toString(),
    fileCount: v1.files.length,
    encryptedAtRest: v1.encryptedAtRest,
    thumbnail: thumbnail.pngBase64 ? Buffer.from(thumbnail.pngBase64, "base64").equals(PNG) : false,
    live: live.ok && "value" in live ? live.value : undefined,
    comment: comments[0]?.body,
  };
}

function runChild(root: string, action: "encrypt" | "rotate" | "decrypt", killAfter: number) {
  const result = spawnSync(process.execPath, ["--import", "tsx", CHILD, root, OS_KEY, action, String(killAfter)], {
    encoding: "utf8",
    timeout: 120_000,
  });
  return { signal: result.signal, stdout: result.stdout, stderr: result.stderr };
}

test("the envelope binds a file to its store and path and escapes lookalike plaintext", () => {
  const key = generateArtifactKey(1);
  const keyFor = (keyId: string) => (keyId === key.keyId ? key : undefined);
  const sealed = sealArtifactFile(key, artifactFileAad("artifacts", "t1/objects/aa"), Buffer.from(MARKER));
  assert.ok(!sealed.includes(MARKER));
  assert.equal(openStoredArtifactFile("artifacts", "t1/objects/aa", sealed, keyFor).toString(), MARKER);
  for (const [scope, path] of [["artifacts", "t2/objects/aa"], ["artifacts", "t1/objects/bb"], ["reviewComments", "t1/objects/aa"]] as const) {
    assert.throws(() => openStoredArtifactFile(scope, path, sealed, keyFor), ArtifactStorageLockedError);
  }
  // A set-aside copy keeps the binding of the file it was.
  const index = sealArtifactFile(key, artifactFileAad("artifacts", "t1/index.json"), Buffer.from("{}"));
  assert.equal(openStoredArtifactFile("artifacts", "t1/index.json.corrupt-5", index, keyFor).toString(), "{}");
  assert.throws(() => openStoredArtifactFile("artifacts", "t1/objects/aa", sealed, () => undefined), /key is not available/u);
  assert.throws(() => openStoredArtifactFile("artifacts", "../x", sealed, keyFor), /Invalid artifact storage path/u);
  // Plaintext that starts like an envelope round-trips exactly once.
  for (const lookalike of ["ORVART1\0abc", "ORVRAW1\0abc", "ordinary"]) {
    const stored = escapeArtifactPlaintext(Buffer.from(lookalike, "latin1"));
    assert.equal(openStoredArtifactFile("artifacts", "t/x", stored, keyFor).toString("latin1"), lookalike);
  }
  assert.deepEqual(parseArtifactKeyring(serializeArtifactKeyring([key])).map((entry) => entry.keyId), [key.keyId]);
});

test("plaintext stays the default and a store without the owner reports sealed files as locked", async () => {
  await withRoot(async (root) => {
    const env = open(root);
    const ids = await seed(env, root);
    const status = await env.service.getArtifactStatus();
    assert.equal(status.mode, "plaintext");
    assert.equal(status.keyAvailable, true);
    assert.ok((await plaintextHits([env.artifactsRoot, env.reviewsRoot])).length > 0);
    const read = await readAll(env, ids);
    assert.equal(read.encryptedAtRest, false);
    assert.equal(read.comment, `Rename ${MARKER}`);
    await env.service.enableArtifactEncryption({ scopes: BOTH });
    await env.service.idle();
    const bare = createArtifactStore({ rootDir: env.artifactsRoot });
    await assert.rejects(bare.listArtifacts({ taskId: "task_a" }), ArtifactStorageLockedError);
    const bareReviews = createReviewCommentStore({ rootDir: env.reviewsRoot, cipher: plaintextArtifactCipher("reviewComments") });
    await assert.rejects(bareReviews.list({ taskId: "task_a" }), /review comments are encrypted/u);
  });
});

test("turning on encrypts every artifact and review file, and later writes are sealed", async () => {
  await withRoot(async (root) => {
    const env = open(root);
    const ids = await seed(env, root);
    const before = await readAll(env, ids);
    const started = await env.service.enableArtifactEncryption({ scopes: BOTH });
    assert.equal(started.mode, "encrypted");
    await env.service.idle();
    const status = await env.service.getArtifactStatus();
    assert.equal(status.conversion, null);
    assert.equal(status.keyAvailable, true);
    assert.deepEqual(status.scopes, BOTH);
    const dirs = [env.artifactsRoot, env.reviewsRoot];
    assert.deepEqual(await plaintextHits(dirs), [], "no plaintext marker anywhere in either store");
    assert.deepEqual(await temporaryFiles(dirs), [], "stale temporary files are removed");
    const onDisk = await keyIdsOnDisk(dirs);
    assert.equal(onDisk.plain, 0);
    assert.deepEqual([...onDisk.sealed], [status.keyId]);
    // Every read goes through the stores and returns the same content.
    const after = await readAll(env, ids);
    assert.deepEqual({ ...after, encryptedAtRest: before.encryptedAtRest }, before);
    assert.equal(after.encryptedAtRest, true);
    // Writes from now on are sealed: a new version, a restore, a comment, live data.
    await writeFile(ids.page, `<h1>fresh-zebrafinch</h1><img src="img/logo.svg">`);
    await env.artifacts.captureVersion({ taskId: "task_a", path: ids.page });
    await env.reviews.add({ taskId: "task_a", anchor: ANCHOR, body: "fresh-zebrafinch" });
    await env.artifacts.liveArtifactState({ taskId: "task_a", artifactId: ids.artifactId, operation: { kind: "set", key: "more", value: "fresh-zebrafinch" } });
    assert.deepEqual(await plaintextHits(dirs, "fresh-zebrafinch"), []);
    await env.artifacts.restoreVersion({ taskId: "task_a", artifactId: ids.artifactId, versionHash: ids.v1 });
    assert.match(await readFile(ids.page, "utf8"), /quokkaplasma v1/u, "restore writes the user's own file");
    assert.equal((await keyIdsOnDisk(dirs)).plain, 0);
    // The keyring holds one key; transcript encryption is untouched.
    const keyring = parseArtifactKeyring((await env.credentials.load(ARTIFACT_KEYRING_CREDENTIAL))!);
    assert.deepEqual(keyring.map((entry) => entry.keyId), [status.keyId]);
    assert.equal((await env.service.getStatus()).mode, "plaintext");
    // A restart reads everything with the key from the credential store.
    const again = open(root);
    await again.service.start();
    await again.service.idle();
    assert.equal((await readAll(again, ids)).comment, `Rename ${MARKER}`);
  });
});

test("a selected scope is encrypted alone, and a changed selection converges with the same key", async () => {
  await withRoot(async (root) => {
    const env = open(root);
    const ids = await seed(env, root);
    await env.service.enableArtifactEncryption({ scopes: { artifacts: false, reviewComments: true } });
    await env.service.idle();
    const first = await env.service.getArtifactStatus();
    assert.deepEqual(await plaintextHits([env.reviewsRoot]), []);
    assert.ok((await plaintextHits([env.artifactsRoot])).length > 0, "artifacts stay plaintext");
    assert.equal((await readAll(env, ids)).encryptedAtRest, false);
    await assert.rejects(
      env.service.enableArtifactEncryption({ scopes: { artifacts: false, reviewComments: false } }),
      /Choose artifact versions, review comments or both/u,
    );
    await env.service.enableArtifactEncryption({ scopes: { artifacts: true, reviewComments: false } });
    await env.service.idle();
    const second = await env.service.getArtifactStatus();
    assert.equal(second.keyId, first.keyId);
    assert.deepEqual(await plaintextHits([env.artifactsRoot]), []);
    assert.ok((await plaintextHits([env.reviewsRoot])).length > 0, "deselected review comments are decrypted");
    const read = await readAll(env, ids);
    assert.equal(read.encryptedAtRest, true);
    assert.equal(read.comment, `Rename ${MARKER}`);
  });
});

test("locked access: without the keyring or with a wrong key nothing is read, set aside or overwritten", async () => {
  await withRoot(async (root) => {
    const env = open(root);
    const ids = await seed(env, root);
    await env.service.enableArtifactEncryption({ scopes: BOTH });
    await env.service.idle();
    const saved = (await env.credentials.load(ARTIFACT_KEYRING_CREDENTIAL))!;
    const keyId = (await env.service.getArtifactStatus()).keyId!;
    const snapshot = async () =>
      Object.fromEntries(
        await Promise.all(
          (await filesUnder(root)).filter((path) => !path.includes("credentials.json")).map(async (path) => [path, (await readFile(path)).toString("base64")]),
        ),
      );
    await env.credentials.delete(ARTIFACT_KEYRING_CREDENTIAL);
    const before = await snapshot();
    const locked = open(root);
    await locked.service.start();
    await locked.service.idle();
    const status = await locked.service.getArtifactStatus();
    assert.equal(status.mode, "encrypted");
    assert.equal(status.keyAvailable, false);
    await assert.rejects(locked.artifacts.listArtifacts({ taskId: "task_a" }), /These artifacts are encrypted and the key is not available/u);
    await assert.rejects(locked.artifacts.readVersion({ taskId: "task_a", artifactId: ids.artifactId, versionHash: ids.v1 }), ArtifactStorageLockedError);
    await assert.rejects(locked.artifacts.captureVersion({ taskId: "task_a", path: ids.page }), ArtifactStorageLockedError);
    await assert.rejects(locked.reviews.list({ taskId: "task_a" }), /These review comments are encrypted/u);
    await assert.rejects(locked.reviews.add({ taskId: "task_a", anchor: ANCHOR, body: "x" }), ArtifactStorageLockedError);
    await assert.rejects(locked.reviews.add({ taskId: "task_new", anchor: ANCHOR, body: "x" }), /nothing was saved/u);
    await assert.rejects(locked.service.disableArtifactEncryption(), /not available/u);
    await assert.rejects(locked.service.rotateArtifactKey(), /not available/u);
    assert.deepEqual(await snapshot(), before, "nothing was set aside, replaced or written");
    // A wrong key with the same id fails authentication: never plaintext.
    const wrong = { ...generateArtifactKey(1), keyId };
    await env.credentials.save(ARTIFACT_KEYRING_CREDENTIAL, serializeArtifactKeyring([wrong]));
    const forged = open(root);
    await assert.rejects(forged.reviews.list({ taskId: "task_a" }), /could not be decrypted/u);
    await assert.rejects(forged.artifacts.listArtifacts({ taskId: "task_a" }), /could not be decrypted/u);
    // Recovery: the keyring is back, everything opens again.
    await env.credentials.save(ARTIFACT_KEYRING_CREDENTIAL, saved);
    const restored = open(root);
    assert.equal((await readAll(restored, ids)).comment, `Rename ${MARKER}`);
  });
});

test("a sealed file cut short is reported damaged, not as a missing key, and is left untouched", async () => {
  const key = generateArtifactKey(1);
  const keyFor = (keyId: string) => (keyId === key.keyId ? key : undefined);
  const sealed = sealArtifactFile(key, artifactFileAad("artifacts", "t1/objects/aa"), Buffer.from(MARKER));
  for (const length of [8, 12, 16, 24, 35, 43]) {
    assert.ok(length < sealed.length - MARKER.length);
    const cut = sealed.subarray(0, length);
    for (const lookup of [keyFor, () => undefined]) {
      assert.throws(
        () => openStoredArtifactFile("artifacts", "t1/objects/aa", cut, lookup),
        (error: unknown) => error instanceof ArtifactStorageLockedError && /damaged or incomplete/u.test(error.message) && !/key is not available/u.test(error.message),
        `length ${length}`,
      );
    }
  }
  assert.throws(() => openStoredArtifactFile("reviewComments", "t1.json", sealed.subarray(0, 12), keyFor), /review comment file is damaged or incomplete/u);

  await withRoot(async (root) => {
    const env = open(root);
    const ids = await seed(env, root);
    await env.service.enableArtifactEncryption({ scopes: BOTH });
    await env.service.idle();
    assert.equal((await env.service.getArtifactStatus()).keyAvailable, true);
    const reviewFile = join(env.reviewsRoot, "task_b.json");
    const indexFile = join(env.artifactsRoot, "task_b", "index.json");
    for (const file of [reviewFile, indexFile]) await writeFile(file, (await readFile(file)).subarray(0, 12));
    const reopened = open(root);
    await reopened.service.start();
    await reopened.service.idle();
    await assert.rejects(reopened.reviews.list({ taskId: "task_b" }), /damaged or incomplete/u);
    await assert.rejects(reopened.artifacts.listArtifacts({ taskId: "task_b" }), /damaged or incomplete/u);
    assert.equal((await readFile(reviewFile)).length, 12, "the cut file is left as it is");
    assert.equal((await readFile(indexFile)).length, 12, "the cut index is not set aside or replaced");
    assert.equal((await readAll(reopened, ids)).comment, `Rename ${MARKER}`, "other tasks still open");
    await reopened.service.idle();
  });
});

test("ciphertext moved between tasks, files or stores is refused, and keys never leave the Host", async () => {
  await withRoot(async (root) => {
    const env = open(root);
    const ids = await seed(env, root);
    await env.service.enableArtifactEncryption({ scopes: BOTH });
    await env.service.idle();
    const keyId = (await env.service.getArtifactStatus()).keyId!;
    // Task A's index and comments copied over task B's.
    await cp(join(env.artifactsRoot, "task_a", "index.json"), join(env.artifactsRoot, "task_b", "index.json"));
    await cp(join(env.reviewsRoot, "task_a.json"), join(env.reviewsRoot, "task_b.json"));
    await assert.rejects(env.artifacts.listArtifacts({ taskId: "task_b" }), ArtifactStorageLockedError);
    await assert.rejects(env.reviews.list({ taskId: "task_b" }), ArtifactStorageLockedError);
    // One object of a version replaced by another sealed object of the same task.
    const objects = await readdir(join(env.artifactsRoot, "task_a", "objects"));
    assert.ok(objects.length >= 2);
    await cp(join(env.artifactsRoot, "task_a", "objects", objects[0]!), join(env.artifactsRoot, "task_a", "objects", objects[1]!));
    await assert.rejects(
      Promise.all([ids.v1, ids.v2].map((versionHash) => env.artifacts.readVersion({ taskId: "task_a", artifactId: ids.artifactId, versionHash }))),
      ArtifactStorageLockedError,
    );
    // The artifact store's cipher cannot open a review file, even at the right path.
    const review = await readFile(join(env.reviewsRoot, "task_a.json"));
    await assert.rejects(env.service.artifactCipher("artifacts").decode("task_a.json", review), ArtifactStorageLockedError);
    // Nothing reachable over RPC yields a key.
    const rendererService = createRendererEncryptedStorageService(env.service);
    assert.deepEqual(Object.keys(rendererService).sort(), [
      "disable",
      "disableArtifactEncryption",
      "enable",
      "enableArtifactEncryption",
      "getArtifactStatus",
      "getStatus",
      "onDidChangeArtifactStatus",
      "onDidChangeStatus",
      "resume",
      "resumeArtifactConversion",
      "rotateArtifactKey",
    ]);
    assert.ok(!JSON.stringify(await rendererService.getArtifactStatus()).includes("key\":"));
    assert.equal(await env.service.keyForAgent(keyId), undefined, "the agent key hand-off answers only the transcript key");
    await assert.rejects(createRendererCredentialService(env.credentials).load(ARTIFACT_KEYRING_CREDENTIAL), /private/u);
  });
});

test("rotation re-encrypts every file and removes the old key only afterwards", async () => {
  await withRoot(async (root) => {
    const env = open(root);
    const ids = await seed(env, root);
    await env.service.enableArtifactEncryption({ scopes: BOTH });
    await env.service.idle();
    const oldKeyId = (await env.service.getArtifactStatus()).keyId!;
    const rotating = await env.service.rotateArtifactKey();
    assert.equal(rotating.conversion?.reason, "rotate");
    assert.notEqual(rotating.keyId, oldKeyId);
    await env.service.idle();
    const status = await env.service.getArtifactStatus();
    assert.equal(status.conversion, null);
    const dirs = [env.artifactsRoot, env.reviewsRoot];
    assert.deepEqual([...(await keyIdsOnDisk(dirs)).sealed], [status.keyId]);
    const keyring = parseArtifactKeyring((await env.credentials.load(ARTIFACT_KEYRING_CREDENTIAL))!);
    assert.deepEqual(keyring.map((entry) => entry.keyId), [status.keyId], "the old key is gone");
    const restarted = open(root);
    assert.equal((await readAll(restarted, ids)).entryText, `<h1>${MARKER} v1</h1><img src="img/logo.svg">`);
  });
});

test("a killed conversion resumes at the next start: encrypt, rotate and decrypt", async () => {
  await withRoot(async (root) => {
    const env = open(root);
    const ids = await seed(env, root);
    const dirs = [env.artifactsRoot, env.reviewsRoot];
    const reference = await readAll(env, ids);

    const encrypting = runChild(root, "encrypt", 3);
    assert.equal(encrypting.signal, "SIGKILL", encrypting.stderr);
    const half = await keyIdsOnDisk(dirs);
    assert.ok(half.sealed.size === 1 && half.plain > 0, "the conversion stopped part way");
    const mixed = open(root);
    assert.deepEqual({ ...(await readAll(mixed, ids)), encryptedAtRest: reference.encryptedAtRest }, reference, "mixed files read");
    assert.equal((await mixed.service.getArtifactStatus()).conversion?.reason, "encrypt");
    await mixed.service.start();
    await mixed.service.idle();
    assert.equal((await mixed.service.getArtifactStatus()).conversion, null);
    assert.deepEqual(await plaintextHits(dirs), []);
    const firstKey = (await mixed.service.getArtifactStatus()).keyId!;

    const rotating = runChild(root, "rotate", 2);
    assert.equal(rotating.signal, "SIGKILL", rotating.stderr);
    const both = await keyIdsOnDisk(dirs);
    assert.equal(both.sealed.size, 2, "files sealed with the old and the new key");
    assert.equal(parseArtifactKeyring((await env.credentials.load(ARTIFACT_KEYRING_CREDENTIAL))!).length, 2);
    const during = open(root);
    assert.equal((await readAll(during, ids)).comment, reference.comment, "both keys open files during a rotation");
    await during.service.start();
    await during.service.idle();
    const rotated = await during.service.getArtifactStatus();
    assert.notEqual(rotated.keyId, firstKey);
    assert.deepEqual([...(await keyIdsOnDisk(dirs)).sealed], [rotated.keyId]);
    assert.equal(parseArtifactKeyring((await env.credentials.load(ARTIFACT_KEYRING_CREDENTIAL))!).length, 1);

    const decrypting = runChild(root, "decrypt", 2);
    assert.equal(decrypting.signal, "SIGKILL", decrypting.stderr);
    assert.ok(await env.credentials.load(ARTIFACT_KEYRING_CREDENTIAL), "the key stays while anything is encrypted");
    const resumed = open(root);
    await resumed.service.start();
    await resumed.service.idle();
    const off = await resumed.service.getArtifactStatus();
    assert.equal(off.mode, "plaintext");
    assert.equal(off.conversion, null);
    assert.equal((await keyIdsOnDisk(dirs)).sealed.size, 0);
    assert.equal(await env.credentials.load(ARTIFACT_KEYRING_CREDENTIAL), null, "the keyring is deleted after decryption");
    assert.deepEqual({ ...(await readAll(resumed, ids)), encryptedAtRest: reference.encryptedAtRest }, reference);
    assert.deepEqual(await temporaryFiles(dirs), []);
  });
});

test("a damaged file stops the conversion with every key kept, and Resume finishes after repair", async () => {
  await withRoot(async (root) => {
    const env = open(root);
    const ids = await seed(env, root);
    await env.service.enableArtifactEncryption({ scopes: BOTH });
    await env.service.idle();
    const path = join(env.reviewsRoot, "task_b.json");
    const good = await readFile(path);
    const damaged = Buffer.from(good);
    damaged[damaged.length - 1] ^= 0xff;
    await writeFile(path, damaged);
    await env.service.disableArtifactEncryption();
    await env.service.idle();
    const stopped = await env.service.getArtifactStatus();
    assert.equal(stopped.conversion?.reason, "decrypt");
    assert.match(stopped.conversion?.lastError ?? "", /1 encrypted file could not be opened \(task_b\.json/u);
    assert.ok(await env.credentials.load(ARTIFACT_KEYRING_CREDENTIAL), "the key is kept");
    assert.deepEqual(await readFile(path), damaged, "the damaged file is left as it is");
    await writeFile(path, good);
    await env.service.resumeArtifactConversion();
    await env.service.idle();
    const done = await env.service.getArtifactStatus();
    assert.equal(done.mode, "plaintext");
    assert.equal(done.conversion, null);
    assert.equal(await env.credentials.load(ARTIFACT_KEYRING_CREDENTIAL), null);
    assert.equal((await readAll(env, ids)).comment, `Rename ${MARKER}`);
  });
});

test("at start, plaintext files written by a build without artifact encryption are sealed", async () => {
  await withRoot(async (root) => {
    const env = open(root);
    const ids = await seed(env, root);
    await env.service.enableArtifactEncryption({ scopes: BOTH });
    await env.service.idle();
    // An older build (no cipher) adds a comment file in plaintext.
    const older = createReviewCommentStore({ rootDir: env.reviewsRoot });
    await older.add({ taskId: "task_c", anchor: ANCHOR, body: "older-build-lyrebird" });
    assert.equal((await plaintextHits([env.reviewsRoot], "older-build-lyrebird")).length, 1);
    const next = open(root);
    await next.service.start();
    await next.service.idle();
    assert.deepEqual(await plaintextHits([env.reviewsRoot], "older-build-lyrebird"), []);
    assert.equal((await next.reviews.list({ taskId: "task_c" }))[0]?.body, "older-build-lyrebird");
    assert.equal((await readAll(next, ids)).comment, `Rename ${MARKER}`);
  });
});

test("two window Hosts: a command waits for the running conversion, and a write during it is kept", async () => {
  await withRoot(async (root) => {
    const markerPath = join(root, ".orvlet", "v2", "artifact-encryption.json");
    const markersDuringConversion: string[] = [];
    let windowB: Env | undefined;
    let pendingWrite: Promise<unknown> | undefined;
    const windowA = open(root, OS_KEY, {
      afterArtifactUnit: async () => {
        markersDuringConversion.push(JSON.parse(await readFile(markerPath, "utf8")).mode);
        // The other window writes a comment while this conversion runs.
        pendingWrite ??= windowB!.reviews.add({ taskId: "task_b", anchor: ANCHOR, body: "concurrent-axolotl" });
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
    });
    windowB = open(root);
    const ids = await seed(windowA, root);
    await windowA.service.enableArtifactEncryption({ scopes: BOTH });
    // Window B asks to turn it off while A converts: B waits for the lock instead of interleaving.
    const turningOff = windowB.service.disableArtifactEncryption();
    await windowA.service.idle();
    await pendingWrite;
    assert.ok(markersDuringConversion.length > 0);
    assert.deepEqual([...new Set(markersDuringConversion)], ["encrypted"], "the marker never changed under A's conversion");
    const afterA = await windowA.service.getArtifactStatus();
    assert.equal(afterA.conversion, null);
    await turningOff;
    await windowB.service.idle();
    const off = await windowB.service.getArtifactStatus();
    assert.equal(off.mode, "plaintext");
    assert.equal(off.conversion, null);
    const dirs = [windowA.artifactsRoot, windowA.reviewsRoot];
    assert.equal((await keyIdsOnDisk(dirs)).sealed.size, 0);
    assert.equal(await windowA.credentials.load(ARTIFACT_KEYRING_CREDENTIAL), null);
    const comments = await windowA.reviews.list({ taskId: "task_b" });
    assert.ok(comments.some((comment) => comment.body === "concurrent-axolotl"), "the concurrent write was kept");
    assert.equal((await readAll(windowA, ids)).comment, `Rename ${MARKER}`);
  });
});
