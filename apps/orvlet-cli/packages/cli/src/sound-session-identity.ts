// Cooperative immutable-input contract; metadata checks are not a filesystem snapshot.
import { lstat, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { hashFiles, weightFiles } from "./sound-model.js";
import { SoundRefusal } from "./sound-refusal.js";
import { sha256Hex } from "./sound-store.js";

async function snapshot(dirs: string[]): Promise<{ stamp: string; files: string[] }> {
  const rows: string[] = [],
    files: string[] = [];
  for (const dir of dirs) {
    const names: string[] = [];
    for await (const entry of await opendir(dir)) {
      names.push(entry.name);
      if (names.length > 256)
        throw new SoundRefusal("Sound session model directory exceeds 256 entries.");
    }
    names.sort();
    for (const name of ["", ...names]) {
      const path = join(dir, name);
      const info = await lstat(path, { bigint: true });
      if (
        info.isSymbolicLink() ||
        (!info.isFile() && !info.isDirectory()) ||
        (name && !name.startsWith(".") && !info.isFile())
      )
        throw new SoundRefusal(
          "Sound sessions require flat regular model inputs without symlinks.",
        );
      // Cache contents are not loaded model inputs. Check hidden entry membership/type only.
      rows.push(
        name.startsWith(".")
          ? `${path}:${info.mode}`
          : `${path}:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.mode}:${info.nlink}`,
      );
      if (name && !name.startsWith(".")) files.push(path);
    }
  }
  return { stamp: JSON.stringify(rows), files };
}

export async function prepareSoundIdentity(model: string, codec: string, signal: AbortSignal) {
  const dirs = await Promise.all([realpath(model), realpath(codec)]);
  if (dirs[0] !== model || dirs[1] !== codec)
    throw new SoundRefusal(
      "Sound sessions require canonical model and codec paths without symlinks.",
    );
  const before = await snapshot(dirs);
  const hashes: Record<string, string> = {};
  for (const path of before.files) {
    signal.throwIfAborted();
    hashes[path] = await hashFiles([path], signal);
  }
  const check = async () => {
    signal.throwIfAborted();
    if ((await snapshot(dirs)).stamp !== before.stamp)
      throw new SoundRefusal(
        "Sound session model inputs changed; session closed. Start a new session to rehash.",
      );
  };
  await check();
  // The explicit digest contract avoids rereading the weights to form an aggregate.
  const modelWeights = await weightFiles(model),
    codecWeights = await weightFiles(codec);
  return {
    check,
    manifest: {
      contract: "orvlet.sound-immutable-session/1",
      fileHashContract: "sha256-basename-newline-bytes/1",
      files: hashes,
      stamp: before.stamp,
    },
    settings: {
      sessionManifestSha256: sha256Hex(JSON.stringify(hashes)),
      modelWeightsSha256: sha256Hex(JSON.stringify(modelWeights.map((p) => hashes[p]))),
      codecWeightsSha256: sha256Hex(JSON.stringify(codecWeights.map((p) => hashes[p]))),
      weightsHashContract: "sha256-json-ordered-file-digests/1",
    },
  };
}
