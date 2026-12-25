// Run with: pnpm exec tsx --test tests/voiceAvatarCharacterStore.row1629.test.ts
// Main's VRM character store (specs/voice-avatar.md, "VRM 3D character from disk"): check and copy,
// an earlier character kept on refusal, a SHA-256 re-check before the bytes leave Main, and removal
// of only its own files.
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createVoiceAvatarCharacterStore } from "../packages/desktop/src/main/voice/voiceAvatarCharacterRow1629.ts";
import { makeTestVrm } from "./fixtures/make-test-vrm.row1629.mjs";

test("a chosen VRM is checked, copied with its meta, re-checked on read and removed", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-vrm-store-"));
  try {
    const directory = join(root, "userData", "voice-avatar");
    const warnings: string[] = [];
    const store = createVoiceAvatarCharacterStore({ directory, now: () => 42, logger: { warn: (message) => warnings.push(message) } });
    assert.equal(await store.get(), null);
    assert.equal(await store.read(), null);
    const source = join(root, "My Character.vrm");
    const bytes: Uint8Array = makeTestVrm();
    await writeFile(source, bytes);
    const chosen = await store.adopt(source);
    assert.ok(chosen.ok);
    assert.equal(chosen.character.fileName, "My Character.vrm");
    assert.equal(chosen.character.title, "Orvlet test character");
    assert.deepEqual(chosen.character.authors, ["Orvlet contributors"]);
    assert.equal(chosen.character.licence, "https://vrm.dev/licenses/1.0/");
    assert.equal(chosen.character.chosenAt, 42);
    assert.deepEqual(await store.get(), chosen.character);
    assert.deepEqual(Buffer.from((await store.read())!), Buffer.from(bytes));
    assert.deepEqual((await readdir(directory)).sort(), ["character.json", "character.vrm"]);

    // A refused file leaves the earlier character in place.
    const bad = join(root, "bad.vrm");
    await writeFile(bad, "not a vrm");
    const refused = await store.adopt(bad);
    assert.ok(!refused.ok && refused.problem === "invalid");
    assert.deepEqual(await store.get(), chosen.character);
    assert.equal((await store.adopt(join(root, "missing.vrm"))).ok, false);

    // A changed copy is not handed out.
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] ^= 0xff;
    await writeFile(join(directory, "character.vrm"), changed);
    assert.equal(await store.read(), null);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0]!, new RegExp(root.replaceAll("/", "\\/")), "the warning names no path");

    await writeFile(join(directory, "unrelated.txt"), "keep");
    await store.remove();
    assert.equal(await store.get(), null);
    assert.deepEqual(await readdir(directory), ["unrelated.txt"], "only Orvlet's two files are deleted");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
