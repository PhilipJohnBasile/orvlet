// Run with: pnpm exec tsx --test packages/shared/test/localModelLibraryFit.row3233.test.ts
// The model library's own data decides the fit: weight-file sizes (a sparse file counts at its declared size) and config.json.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readLibraryModelFits } from "../src/node/local-model-library-fit-node.ts";

const GIB = 1024 ** 3;
const config = { num_hidden_layers: 80, num_attention_heads: 64, num_key_value_heads: 8, hidden_size: 8192, max_position_embeddings: 131072 };

async function model(root: string, name: string, bytes: number): Promise<void> {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, "config.json"), JSON.stringify(config));
  const file = join(root, name, "model.safetensors");
  await writeFile(file, "");
  await truncate(file, bytes); // sparse: declared size without the data
}

test("a sparse oversized entry is too large, a small one fits, in the managed folder and in an added root", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-lib-"));
  const managed = join(home, ".orvlet", "models");
  const added = join(home, "extra");
  await model(managed, "Small--Tiny", 1 * GIB);
  await model(added, "Giant-70B", 4096 * GIB);
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await writeFile(join(home, ".orvlet", "v2", "setting.json"), JSON.stringify({ orvletModelLibraryFolders: [{ id: "extra", path: added }] }));
  const env = { ORVLET_DATA_BASE_DIR: home, ORVLET_DESKTOP_HOME_DIR: home } as NodeJS.ProcessEnv;
  const fits = await readLibraryModelFits(env, 64 * GIB);
  const byId = new Map(fits.map((entry) => [entry.id, entry]));
  assert.equal(byId.get("Small--Tiny")?.estimate.level, "fits");
  const giant = byId.get("library/extra/Giant-70B");
  assert.equal(giant?.estimate.level, "too-large");
  assert.equal(giant?.weightsBytes, 4096 * GIB);
  // The same entries on a larger Mac: the estimate follows the memory, and the cache is per revision and memory size.
  const bigMac = await readLibraryModelFits(env, 8192 * GIB);
  assert.equal(bigMac.find((entry) => entry.id === "library/extra/Giant-70B")?.estimate.level, "fits");
});
