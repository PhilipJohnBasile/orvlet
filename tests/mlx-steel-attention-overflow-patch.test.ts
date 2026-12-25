// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { applyExactPatch } from "../packages/desktop/scripts/prepare-orvlet-engine-swift.mjs";
import { auditMetalTranslationUnit } from "../packages/shared/src/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync.js";

const engine = new URL("../packages/desktop/native/orvlet-engine/", import.meta.url);
const read = (path: string) => readFile(new URL(path, engine), "utf8");
const digest = (source: string) => createHash("sha256").update(source).digest("hex");

// Exact pinned upstream table. The generated copy uses relative include paths.
const upstream = String.raw`// Copyright © 2024-26 Apple Inc.

// clang-format off
#include "mlx/backend/metal/kernels/utils.h"

#include "mlx/backend/metal/kernels/steel/attn/kernels/steel_attention.h"

#define instantiate_attn(tname, dtype, bq, bk, bd, bv, wm, wn, mname, mtype) \
  instantiate_kernel(                                                        \
      "steel_attention_" #tname "_bq" #bq "_bk" #bk "_bd" #bd "_bv" #bv      \
      "_wm" #wm "_wn" #wn "_mask" #mname,                                    \
  attention, dtype, bq, bk, bd, bv, wm, wn, mtype, float)

#define instantiate_attn_helper(iname, itype, bq, bk, bd, bv, wm, wn) \
    instantiate_attn(iname, itype, bq, bk, bd, bv, wm, wn, iname, itype) \
    instantiate_attn(iname, itype, bq, bk, bd, bv, wm, wn, bool_, bool)

#define instantiate_attn_shapes_helper(iname, itype)  \
    instantiate_attn_helper(iname, itype, 32, 16, 192, 192, 4, 1) \
    instantiate_attn_helper(iname, itype, 32, 16, 128, 128, 4, 1) \
    instantiate_attn_helper(iname, itype, 32, 32,  96,  96, 4, 1) \
    instantiate_attn_helper(iname, itype, 32, 32,  96,  64, 4, 1) \
    instantiate_attn_helper(iname, itype, 32, 32,  80,  80, 4, 1) \
    instantiate_attn_helper(iname, itype, 32, 32,  72,  72, 4, 1) \
    instantiate_attn_helper(iname, itype, 32, 32,  64,  64, 4, 1)

instantiate_attn_shapes_helper(float16, half);
instantiate_attn_shapes_helper(bfloat16, bfloat16_t);
instantiate_attn_shapes_helper(float32, float);

instantiate_attn_helper(float16, half, 32, 16, 256, 256, 4, 2);
instantiate_attn_helper(float16, half, 32, 32, 256, 256, 4, 2);
instantiate_attn_helper(bfloat16, bfloat16_t, 32, 16, 256, 256, 4, 2);
instantiate_attn_helper(bfloat16, bfloat16_t, 32, 32, 256, 256, 4, 2);
instantiate_attn_helper(float32, float, 32, 16, 256, 256, 4, 2);
// clang-format on
`;

// Pinned storage declarations from steel_attention.h, isolated from Metal arithmetic.
const header = `template <typename T, int BQ, int BK, int BD, int BV, int WM, int WN, typename Mask, typename AccumType>
kernel void attention() {
  constexpr short padQ = 16 / sizeof(T);
  constexpr short padK = 16 / sizeof(T);
  constexpr short padV = 16 / sizeof(T);

  constexpr short LDQ_tgp = BD + padQ;
  constexpr short LDK_tgp = BK + padK;
  constexpr short LDV_tgp = BV + padV;

  constexpr short tgp_mem_0 = (BK + padK) * (BD);
  constexpr short tgp_mem_1 = BK * (BV + padV);
  constexpr short tgp_mem_s = tgp_mem_0 > tgp_mem_1 ? tgp_mem_0 : tgp_mem_1;
  constexpr bool q_in_registers = (WN == 2) && (BK == 32 || sizeof(T) == 4);
  constexpr short q_tgp_mem_s = q_in_registers ? 1 : BQ * (BD + padQ);

  threadgroup T Q_smem[q_tgp_mem_s];
  threadgroup T KV_smem[tgp_mem_s];

}`;

function audit(table: string) {
  return auditMetalTranslationUnit(table, {}, {
    resolveInclude(path) {
      return { path, content: path.endsWith("steel_attention.h") ? header : "" };
    },
  });
}

for (const kind of ["table", "generated-table"]) {
  test(`D=192 float32 storage in the ${kind} for both mask types`, async () => {
    const name = `mlx-swift-steel-attention-d192-${kind}`;
    const manifest = JSON.parse(await read(`patches/${name}.json`));
    const lock = JSON.parse(await read("Package.resolved"));
    assert.equal(manifest.revision, lock.pins.find((pin: { identity: string }) => pin.identity === manifest.package).state.revision);
    const original = kind === "table" ? upstream : upstream.replaceAll("mlx/backend/metal/kernels/", "../../../");
    assert.equal(digest(original), manifest.beforeSha256);
    const patched = applyExactPatch(original, await read(`patches/${manifest.patch}`));
    assert.equal(digest(patched), manifest.afterSha256);
    for (const [table, width, bytes] of [[original, 1, 40448], [patched, 2, 15364]] as const) {
      const result = audit(table);
      const concrete = result.parsedKernels.filter((kernel) => kernel.instantiated);
      assert.equal(concrete.length, 52);
      for (const mask of ["bool_", "float32"]) {
        const name = `steel_attention_float32_bq32_bk16_bd192_bv192_wm4_wn${width}_mask${mask}`;
        assert.equal(concrete.find((kernel) => kernel.name === name)?.staticThreadgroupBytes, bytes);
      }
      assert.ok(concrete.every((kernel) => kernel.staticThreadgroupBytes > 0));
      assert.equal(concrete.filter((kernel) => kernel.staticThreadgroupBytes > 32768).length, width === 1 ? 2 : 0);
    }
  });
}

test("pristine and D=512-prepared dispatchers share a verified final hash", async () => {
  const manifest = JSON.parse(await read("patches/mlx-swift-sdpa-d512-nax-threshold.json"));
  const [pristine, prepared] = manifest.upgrades;
  const [threshold, dispatch] = pristine.patches;
  assert.equal(pristine.beforeSha256, manifest.beforeSha256);
  assert.equal(threshold.patch, manifest.patch);
  assert.equal(threshold.afterSha256, prepared.beforeSha256);
  assert.equal(dispatch.patch, prepared.patch);
  assert.equal(dispatch.afterSha256, manifest.afterSha256);
  const patch = await read(`patches/${dispatch.patch}`);
  assert.match(patch, /^\+  int wn = \(bd == 256 \|\| \(bd == 192 && q\.dtype\(\) == float32\)\) \? 2 : 1;$/m);
});
