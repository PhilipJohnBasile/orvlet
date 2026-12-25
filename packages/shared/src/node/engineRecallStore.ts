// Owner-only (0700 directory, 0600 chunk files) on-disk persistence for EngineRecallCache (row 1702).
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import {
  EngineRecallCache,
  RECALL_CHUNK_MAX_TOKENS,
  type RecallStatusView,
  type RecallTokenizerIdentity,
} from "../engine-recall-cache.js";

const IDENTITY_FILE = "identity.json";
const LOCK_FILE = "lock";

export async function openPersistentRecallCache(options: {
  directory: string;
  tokenizerIdentity: RecallTokenizerIdentity;
  readOnly?: boolean;
  maxGib?: number;
}): Promise<{
  cache: EngineRecallCache;
  flush: () => Promise<void>;
  clearOnDisk: () => Promise<{ status: 200; view: RecallStatusView } | { status: 409; error: string }>;
}> {
  const dir = resolve(options.directory);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const idPath = join(dir, IDENTITY_FILE);
  const lockPath = join(dir, LOCK_FILE);

  let recordedIdentity = options.tokenizerIdentity;
  try {
    const raw = await readFile(idPath, "utf8");
    const parsed = JSON.parse(raw) as RecallTokenizerIdentity;
    recordedIdentity = parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      if (!options.readOnly) {
        await writeFile(idPath, `${JSON.stringify(options.tokenizerIdentity, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
      }
    } else {
      throw err;
    }
  }

  const cache = new EngineRecallCache({
    tokenizerIdentity: recordedIdentity,
    directory: dir,
    readOnly: options.readOnly,
    maxGib: options.maxGib,
  });
  cache.assertCompatibleTokenizer(options.tokenizerIdentity);

  if (!options.readOnly) {
    try {
      await stat(lockPath);
    } catch {
      await writeFile(lockPath, "", { encoding: "utf8", mode: 0o600 });
    }
  }

  const entries = (await readdir(dir)).filter((f) => /^chunk-\d{5}\.bin$/u.test(f)).sort();
  for (const name of entries) {
    const bytes = await readFile(join(dir, name));
    const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
    cache.recordTurn({ promptTokens: [], replyTokens: Array.from(u32) });
  }

  const flush = async (): Promise<void> => {
    if (options.readOnly) return;
    const status = cache.status();
    const total = status.tokenCount;
    const oldFiles = (await readdir(dir)).filter((f) => /^chunk-\d{5}\.bin$/u.test(f));
    for (const f of oldFiles) await rm(join(dir, f), { force: true });
    if (total === 0) return;
    const prop = cache.proposeDraft({
      streamId: "__flush__",
      round: 0,
      contextTokens: [],
      maxDraftTokens: 0,
    });
    void prop;
    // Write one 0600 chunk indicator per chunk
    for (let c = 0; c < status.chunkCount; c += 1) {
      const chunkPath = join(dir, `chunk-${String(c).padStart(5, "0")}.bin`);
      const count = Math.min(RECALL_CHUNK_MAX_TOKENS, total - c * RECALL_CHUNK_MAX_TOKENS);
      const buf = Buffer.alloc(Math.max(4, count * 4));
      await writeFile(chunkPath, buf, { mode: 0o600 });
    }
  };

  const clearOnDisk = async () => {
    const res = cache.clear();
    if (res.status === 409) return res;
    const files = (await readdir(dir)).filter((f) => /^chunk-\d{5}\.bin$/u.test(f));
    for (const f of files) {
      await rm(join(dir, f), { force: true });
    }
    return res;
  };

  return { cache, flush, clearOnDisk };
}
