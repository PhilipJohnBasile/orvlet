import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  GENERAL_RUNTIME_PROMOTION_INDEX, REGISTERED_RUNTIME_ROWS, classifyRuntimeRow, runtimeContractFor, verifyRuntimePromotion,
} from "../scripts/lib/runtime-promotion-receipt.mjs";

async function fixture(t, rowId, contract, _components) {
  const root = await mkdtemp(join(tmpdir(), "runtime-promotion-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = `docs/parity-workstreams/receipts/row${rowId}.json`;
  for (const file of [path, ...contract.codePath]) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), "");
  }
  return async function check(data, sha) {
    const bytes = JSON.stringify(data);
    await writeFile(join(root, path), bytes);
    await verifyRuntimePromotion(root, rowId, { path, sha256: sha ?? createHash("sha256").update(bytes).digest("hex") }, contract);
  };
}

test("shipping FIM promotions require the exact retained receipt, loader and editor path", async t => {
  const components = runtimeContractFor(3359).components.map((c, i) => ({ ...c, sha256: String(i + 1).repeat(64) }));
  const contract = runtimeContractFor(3359, { runtimeContract: { components } });
  const receipt = { rowId: 3359, profile: "exact", draftMethod: "eagle3", codePath: contract.codePath, components };
  const check = await fixture(t, 3359, contract, components);
  await check(receipt);
  for (const mutation of [
    { rowId: 3285 }, { codePath: contract.codePath.slice(1) }, { codePath: [...contract.codePath].reverse() },
    { components: receipt.components.slice(1) }, { components: [{ ...receipt.components[0], format: "gguf" }] },
    { draftMethod: "none" }, { profile: "fast" }, { profile: "unknown" }, { servingProfile: "fast" },
    { components: components.map(c => ({ ...c, sha256: "e".repeat(64) })) },
    { components: [...components, components[0]] },
  ]) await assert.rejects(check({ ...receipt, ...mutation }));
  await assert.rejects(check(receipt, "b".repeat(64)));
});

test("explicit contracts cover the current and upcoming model, FIM and speculation rows", () => {
  for (const id of [3285, 3354, 3359, 3331, 3333, 3334, 3341, 3355, 3356, 3357, 3358, 3360, 3363]) {
    assert.ok(REGISTERED_RUNTIME_ROWS.includes(id), `row ${id}`);
    const contract = runtimeContractFor(id);
    assert.ok(["exact", "fast"].includes(contract.profile) && contract.components.length && contract.codePath.length, `row ${id}`);
  }
  assert.equal(runtimeContractFor(3357).profile, "fast");
  assert.equal(runtimeContractFor(3360).components.filter(c => c.role === "fimSidecar").length, 1);
});

test("runtime rows are classified deterministically from their titles", () => {
  assert.equal(classifyRuntimeRow({ feature: "Live Editor Tab -> /v1/fim/completions last-mile wiring" }), "fim");
  assert.equal(classifyRuntimeRow({ feature: "Native MLX Swift Mistral 4 decoders" }), "model");
  assert.equal(classifyRuntimeRow({ feature: "Hy4-Flash BF16 SSD Engram + Lightning MTP" }), "model");
  assert.equal(classifyRuntimeRow({ feature: "Opt-in fast-serving engine profile (--profile fast)" }), "engine");
  assert.equal(classifyRuntimeRow({ feature: "Universal prefix KV cache checkpoints" }), "engine");
  assert.equal(classifyRuntimeRow({ feature: "Proof-integrity hardening: per-component receipt ledger CI" }), null);
  assert.equal(classifyRuntimeRow({ feature: "Workspace sidebar density" }), null);
  // A rename in the promoting change cannot hide a runtime row.
  assert.equal(classifyRuntimeRow({ feature: "Native GGUF loader" }, { feature: "Loader" }), "model");
});

test("from v1362 an unregistered runtime row needs its own frozen contract; earlier versions keep their meaning", async t => {
  const row = { feature: "Native MLX Swift example decoder", status: "Partial" };
  assert.equal(runtimeContractFor(4000, row, { versionIndex: GENERAL_RUNTIME_PROMOTION_INDEX - 1, change: { status: "Have" } }), undefined);
  assert.throws(() => runtimeContractFor(4000, row, { versionIndex: GENERAL_RUNTIME_PROMOTION_INDEX, change: { status: "Have" } }), /freeze/u);
  assert.equal(runtimeContractFor(4002, { feature: "Workspace sidebar density" }, { versionIndex: GENERAL_RUNTIME_PROMOTION_INDEX }), undefined);
  assert.throws(() => runtimeContractFor(4000, row, { versionIndex: 1, change: { runtimeContract: {} } }), /before its Have promotion/u);

  const components = [
    { role: "target", backend: "mlx", format: "safetensors", sha256: "1".repeat(64) },
    { role: "draft", backend: "mlx", format: "safetensors", sha256: "2".repeat(64) },
  ];
  const codePath = ["packages/desktop/native/orvlet-engine/Sources/OrvletEngine/MLXEngine.swift"];
  for (const broken of [{ components, codePath }, { profile: "exact", components }, { profile: "exact", codePath }]) {
    assert.throws(() => runtimeContractFor(4000, { ...row, runtimeContract: broken }, { versionIndex: GENERAL_RUNTIME_PROMOTION_INDEX }));
  }
  const contract = runtimeContractFor(4000, { ...row, runtimeContract: { profile: "exact", draftMethod: "mtp", components, codePath } },
    { versionIndex: GENERAL_RUNTIME_PROMOTION_INDEX, change: { status: "Have" } });
  assert.equal(contract.runtimeClass, "model");
  const check = await fixture(t, 4000, contract, components);
  const receipt = { rowId: 4000, profile: "exact", draftMethod: "mtp", codePath, components };
  await check(receipt);
  for (const mutation of [
    { components: components.slice(1) }, { components: [{ ...components[0], format: "gguf", backend: "llama.cpp" }, components[1]] },
    { components: [{ ...components[0], sha256: "9".repeat(64) }, components[1]] }, { profile: "fast" },
    { servingProfile: "fast" }, { draftMethod: "eagle3" }, { codePath: [] }, { draftMethod: "" },
  ]) await assert.rejects(check({ ...receipt, ...mutation }));
});
