// Runtime promotion receipts: what a result must record before it counts as proven.
// Pure classification plus one hash-bound receipt verifier; the ledger checker owns iteration.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

const engine = "packages/desktop/native/orvlet-engine/Sources/OrvletEngine/";
const native = { role: "target", backend: "mlx", format: "safetensors" };
const draft = { ...native, role: "draft" };
const mlx = engine + "MLXEngine.swift";
const wisp = { profile: "exact", components: [native, draft], draftMethod: "eagle3", codePath: [engine + "FIMCompletionsAPI.swift"] };
const contracts = new Map([
  [3285, { profile: "exact", components: [native, { role: "target", backend: "llama.cpp", format: "gguf" }],
    codePath: [mlx] }],
  [3331, { profile: "exact", components: [native], draftMethod: "none", codePath: [mlx] }],
  [3333, { profile: "exact", components: [native, { ...native, role: "engram" }, draft], draftMethod: "mtp",
    codePath: [mlx, engine + "NativeHy4FlashModel.swift"] }],
  [3334, { profile: "exact", components: [native], codePath: [mlx, engine + "NativeInkling2Kernels.swift"] }],
  [3341, { profile: "exact", components: [native, draft], draftMethod: "mtp",
    codePath: [mlx, engine + "NativePrismHadamardQwen35.swift"] }],
  [3354, wisp],
  [3355, { profile: "exact", components: [native, draft], draftMethod: "dflash2",
    codePath: [mlx, engine + "NativeDFlashSpeculation.swift"] }],
  [3356, { profile: "exact", components: [native, draft], draftMethod: "dspark", codePath: [mlx, engine + "NativeDSpark.swift"] }],
  [3357, { profile: "fast", components: [native], codePath: [engine + "EngineServingProfile.swift", mlx] }],
  [3358, { profile: "exact", components: [native, draft], draftMethod: "mtp", codePath: [mlx] }],
  [3359, { ...wisp, codePath: ["packages/ui/src/file-editor/codemirror/ghostText.ts",
    "packages/services/src/editor-completions/editorCompletionService.ts", ...wisp.codePath] }],
  [3360, { profile: "exact", components: [native, { ...native, role: "fimSidecar" }, draft], draftMethod: "eagle3",
    codePath: [engine + "EngineFIMSidecarSlot.swift", engine + "EngineGovernor.swift", ...wisp.codePath] }],
  [3363, { profile: "exact", components: [native, draft], codePath: [mlx, engine + "NativeTreeWYTwigGDN.swift"] }],
]);

/** Row IDs with an explicit, source-registered runtime contract. */
export const REGISTERED_RUNTIME_ROWS = Object.freeze([...contracts.keys()]);

/**
 * Zero-based version index from which every model, engine or FIM Have promotion needs a runtime
 * receipt, registered or not (v1362 onward). Earlier versions keep their original meaning.
 */
export const GENERAL_RUNTIME_PROMOTION_INDEX = 1361;

// A row's runtime class comes from its feature title only, never from a free-form status note.
const fim = /\b(?:FIM|fill-in-the-middle|fimSidecar)\b/iu;
const model = /\b(?:MLX|GGUF|llama\.cpp|safetensors|drafter|speculative|speculation|EAGLE-?\d*|MTP|DFlash\d*|DSpark|LoopCD|quantiz(?:ed|ation)|model weights|model famil(?:y|ies)|open-weight|decoders?|looped transformers?)\b/iu;
const engineRow = /\b(?:orvlet-engine|inference engine|serving profile|engine profile|engine architecture|Metal kernels?|KV cache|KV-cache|prefill)\b/iu;

/**
 * Deterministic runtime class of a ledger row: "fim", "model", "engine" or null. The previous
 * title and any title the promoting change supplies are both read, so a rename cannot evade it.
 */
export function classifyRuntimeRow(previous, change) {
  const title = `${previous?.feature ?? ""}\n${change?.feature ?? ""}`;
  if (fim.test(title)) return "fim";
  if (model.test(title)) return "model";
  if (engineRow.test(title)) return "engine";
  return null;
}

/**
 * The contract a Have promotion must satisfy, or undefined when none applies. Registered rows use
 * their source contract with the components frozen in an earlier version. From v1362 an
 * unregistered model, engine or FIM row must have frozen its own complete contract before promotion.
 */
export function runtimeContractFor(rowId, previous, { versionIndex, change } = {}) {
  assert.ok(!change?.runtimeContract, `Row ${rowId}: register or amend the runtime contract before its Have promotion`);
  const required = contracts.get(rowId);
  const frozen = previous?.runtimeContract;
  if (required) return { ...required, frozenComponents: frozen?.components };
  const general = Number.isInteger(versionIndex) && versionIndex >= GENERAL_RUNTIME_PROMOTION_INDEX;
  const runtimeClass = general ? classifyRuntimeRow(previous, change) : null;
  if (runtimeClass) {
    assert.ok(frozen && typeof frozen === "object",
      `Row ${rowId} is a ${runtimeClass} row: freeze its runtimeContract in an earlier version before a Have promotion`);
    assert.ok(["exact", "fast"].includes(frozen.profile),
      `Row ${rowId}: the frozen runtimeContract needs an exact or fast profile`);
    assert.ok(Array.isArray(frozen.codePath) && frozen.codePath.length > 0 && frozen.codePath.every(hasText),
      `Row ${rowId}: the frozen runtimeContract needs its shipping codePath`);
    assert.ok(Array.isArray(frozen.components) && frozen.components.length > 0,
      `Row ${rowId}: the frozen runtimeContract needs its components`);
    return { ...frozen, runtimeClass };
  }
  return frozen;
}

function hasText(s) { return typeof s === "string" && s.trim().length > 0; }
const digest = /^[a-f0-9]{64}$/u;

export async function verifyRuntimePromotion(root, rowId, binding, contract) {
  assert.ok(binding && typeof binding.path === "string" &&
    binding.path.startsWith("docs/parity-workstreams/receipts/") && binding.path.endsWith(".json") &&
    digest.test(binding.sha256), `Row ${rowId} requires a hash-bound runtime receipt`);
  const resolvedRoot = await realpath(root);
  async function file(relative) {
    assert.ok(hasText(relative) && !path.isAbsolute(relative) && path.normalize(relative) === relative &&
      !relative.startsWith(".."));
    const absolute = path.join(resolvedRoot, relative);
    assert.equal(await realpath(absolute), absolute, "Receipt and shipping paths must be direct repository files");
    assert.ok((await stat(absolute)).isFile());
    return absolute;
  }
  const bytes = await readFile(await file(binding.path));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), binding.sha256, "Runtime receipt digest mismatch");
  const receipt = JSON.parse(bytes);
  assert.equal(receipt.rowId, rowId);
  assert.ok(["exact", "fast"].includes(receipt.profile) && hasText(receipt.draftMethod));
  assert.ok(["exact", "fast"].includes(contract.profile), "The runtime contract needs an arithmetic profile");
  assert.equal(receipt.profile, contract.profile, "Receipt differs from the frozen arithmetic profile");
  // An engine that reports its serving profile must report the same one the receipt claims.
  if (receipt.servingProfile !== undefined) {
    assert.equal(receipt.servingProfile, receipt.profile, "Receipt serving profile differs from its arithmetic profile");
  }
  if (contract.draftMethod) assert.equal(receipt.draftMethod, contract.draftMethod);
  assert.ok(Array.isArray(receipt.components) && receipt.components.length > 0);
  for (const c of receipt.components) {
    assert.ok(c && [c.role, c.backend, c.format].every(hasText) && digest.test(c.sha256));
  }
  assert.ok(Array.isArray(contract.components) && contract.components.length > 0);
  const pins = contracts.has(rowId) ? contract.frozenComponents : contract.components;
  assert.ok(Array.isArray(pins) && pins.length > 0, "Register expected component digests before promotion");
  const matches = (actual, expected) => actual.role === expected.role && actual.backend === expected.backend &&
    actual.format === expected.format;
  assert.ok(contract.components.every(expected => pins.some(pin => matches(pin, expected))),
    "Frozen components omit a required loader or format");
  const remaining = receipt.components.slice();
  for (const pin of pins) {
    assert.ok(digest.test(pin.sha256), "Each frozen component needs a SHA-256 digest");
    const index = remaining.findIndex(component => matches(component, pin) && component.sha256 === pin.sha256);
    assert.ok(index >= 0, "Runtime artifact differs from its registered digest, loader or format");
    remaining.splice(index, 1);
  }
  assert.equal(remaining.length, 0, "Runtime receipt includes an unregistered component");
  assert.ok(Array.isArray(contract.codePath) && contract.codePath.length > 0);
  assert.ok(Array.isArray(receipt.codePath));
  let next = 0;
  for (const source of receipt.codePath) {
    await file(source);
    if (source === contract.codePath[next]) next++;
  }
  assert.equal(next, contract.codePath.length, "Receipt omits the registered shipping path");
}
