// Row 2817 (specs/model-studio-bundle-row2817.md): a signed bundle publishes to a folder and a registry, import
// re-hashes and verifies the signature, tampering is refused with nothing imported, and an unknown signer needs trust.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StudioBundles } from "../packages/desktop/src/main/training/studioBundleRow2817.ts";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "bundle-"));
  const src = join(dir, "src");
  await mkdir(src, { recursive: true });
  await writeFile(join(src, "adapters.safetensors"), "weights-bytes");
  await writeFile(join(src, "adapter_config.json"), "{}");
  await writeFile(join(src, ".orvlet-adapter.json"), JSON.stringify({ id: "my-adapter" }));
  const files = ["adapters.safetensors", "adapter_config.json", ".orvlet-adapter.json"].map((name) => ({ relative: `adapter/${name}`, absolute: join(src, name), role: "adapter" as const }));
  const generated = [{ relative: "MODEL_CARD.md", content: "# card\n", role: "card" as const }, { relative: "recipe.json", content: "{}", role: "recipe" as const }];
  return { dir, files, generated };
}
const idOf = (json: string) => (JSON.parse(json) as { id: string }).id;

test("publish to a folder, then import verifies, stages and shows the adapter", async () => {
  const { dir, files, generated } = await fixture();
  try {
    const a = new StudioBundles({ root: join(dir, "a-keys"), now: () => 1000 });
    await mkdir(join(dir, "out"));
    const published = await a.publish({ kind: "adapter", name: "my adapter", baseModel: "base", files, generated, omitted: [], destination: { kind: "folder", path: join(dir, "out") } });
    assert.match(published.path, /my-adapter\.orvlet-model$/);
    assert.equal(published.files, 5);
    const inspection = await a.inspect(published.path);
    assert.equal(inspection.ok, true, inspection.problems.join(";"));
    assert.equal(inspection.signerTrusted, true);

    // Another Orvlet (another key) sees an unknown signer.
    const b = new StudioBundles({ root: join(dir, "b-keys"), now: () => 2000 });
    assert.equal((await b.inspect(published.path)).signerTrusted, false);
    const target = { adaptersRoot: join(dir, "adapters"), modelsDirectory: join(dir, "models"), adapterIdOf: idOf };
    await assert.rejects(b.importBundle({ path: published.path, trustSigner: false, ...target }), /unknown signer/);
    assert.deepEqual(await readdir(join(dir, "adapters")).catch(() => []), [], "nothing appears without trust");
    const imported = await b.importBundle({ path: published.path, trustSigner: true, ...target });
    assert.equal(imported.importedTo, join(dir, "adapters", "my-adapter"));
    assert.equal(await readFile(join(dir, "adapters", "my-adapter", "adapters.safetensors"), "utf8"), "weights-bytes");
    assert.equal((await b.inspect(published.path)).signerTrusted, true, "the signer is remembered");
    await assert.rejects(b.importBundle({ path: published.path, trustSigner: false, ...target }), /already exists/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a changed, missing or extra file or a forged manifest is refused and nothing is imported", async () => {
  const { dir, files, generated } = await fixture();
  try {
    const a = new StudioBundles({ root: join(dir, "keys"), now: () => 1 });
    await mkdir(join(dir, "out"));
    const { path } = await a.publish({ kind: "adapter", name: "x", files, generated, omitted: [], destination: { kind: "folder", path: join(dir, "out") } });
    const target = { adaptersRoot: join(dir, "adapters"), modelsDirectory: join(dir, "models"), adapterIdOf: idOf };

    await writeFile(join(path, "adapter", "adapters.safetensors"), "tampered");
    const changed = await a.inspect(path);
    assert.equal(changed.ok, false);
    assert.match(changed.problems.join(" "), /adapters\.safetensors does not match/);
    await assert.rejects(a.importBundle({ path, trustSigner: true, ...target }), /not imported/);
    await writeFile(join(path, "adapter", "adapters.safetensors"), "weights-bytes");
    assert.equal((await a.inspect(path)).ok, true);

    await writeFile(join(path, "extra.txt"), "x");
    assert.match((await a.inspect(path)).problems.join(" "), /extra\.txt is in the bundle/);
    await rm(join(path, "extra.txt"));

    const manifest = JSON.parse(await readFile(join(path, "bundle.json"), "utf8"));
    manifest.name = "renamed";
    await writeFile(join(path, "bundle.json"), JSON.stringify(manifest));
    assert.match((await a.inspect(path)).problems.join(" "), /signature does not match/);
    assert.equal(await stat(join(dir, "adapters")).then(() => true, () => false), false, "no library folder was created");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a registry keeps an index of what was published and refuses to overwrite a bundle", async () => {
  const { dir, files, generated } = await fixture();
  try {
    const a = new StudioBundles({ root: join(dir, "keys"), now: () => 5 });
    await mkdir(join(dir, "reg"));
    const result = await a.publish({ kind: "adapter", name: "one", files, generated, omitted: ["evaluations"], destination: { kind: "registry", path: join(dir, "reg") } });
    assert.match(result.path, /reg\/bundles\/one\.orvlet-model$/);
    const entries = await a.listRegistry(join(dir, "reg"));
    assert.deepEqual(entries.map((e) => [e.name, e.bundle, e.files]), [["one", "bundles/one.orvlet-model", 5]]);
    await assert.rejects(a.publish({ kind: "adapter", name: "one", files, generated, omitted: [], destination: { kind: "registry", path: join(dir, "reg") } }), /already exists/);
    assert.equal((await a.listRegistry(join(dir, "reg"))).length, 1);
    assert.deepEqual((await readdir(join(dir, "reg", "bundles"))).filter((n) => n.startsWith(".partial")), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
