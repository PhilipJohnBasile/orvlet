// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  branchesOverlap,
  evalMslConstInt,
  mslTypeStorageBytes,
  preprocessAndLexMsl,
  scanMslDeclarations,
} from "../src/wave-a4/msl-preprocessor-and-lexer.js";
import {
  auditMetalLibraryLoadSafety,
  auditMetalTranslationUnit,
} from "../src/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync.js";

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const defaultCorpus = process.env.ORVLET_SHADER_AUDIT_ROOT ?? join(repoRoot, "packages/desktop/native");
const hasRealCorpus = await stat(join(defaultCorpus, "orvlet-engine/.build")).then((s) => s.isDirectory(), () => false);

test("line-spliced macros expand #, ##, and __VA_ARGS__ while preserving exact physical line numbers", () => {
  const source = [
    "#include <metal_stdlib>", // line 1
    "using namespace metal;", // line 2
    "#define BLOCK_DIM \\", // line 3
    "  (32 * \\", // line 4
    "   4)", // line 5
    "#define DECL_KERNEL(prefix, suffix, ...) \\", // line 6
    "  template [[host_name(#prefix \"_\" #suffix)]] \\", // line 7
    "  [[kernel]] decltype(tpl_##suffix<__VA_ARGS__>) tpl_##suffix<__VA_ARGS__>;", // line 8
    "template <typename T, int N>", // line 9
    "[[kernel, max_total_threads_per_threadgroup(BLOCK_DIM)]] void tpl_scale(", // line 10
    "    device T* out [[buffer(0)]],", // line 11
    "    uint gid [[thread_position_in_grid]]) {", // line 12
    "  threadgroup T tile[N];", // line 13
    "  tile[0] = out[gid];", // line 14
    "}", // line 15
    "DECL_KERNEL(vec, scale, float4, 256)", // line 16 -> 256 * 16 = 4096 bytes (safe)
    "DECL_KERNEL(overflow, scale, float4, 2049)", // line 17 -> 2049 * 16 = 32784 bytes (> 32 KiB!)
  ].join("\r\n");

  const audit = auditMetalTranslationUnit(source);
  assert.equal(audit.safe, false);
  assert.deepEqual(audit.kernels, ["vec_scale"]);
  assert.equal(audit.parsedKernels.length, 2);
  assert.equal(audit.parsedKernels[0]?.name, "vec_scale");
  assert.equal(audit.parsedKernels[0]?.staticThreadgroupBytes, 4096);
  assert.deepEqual(audit.parsedKernels[0]?.sizeAttributes[0]?.resolvedThreads, [128]);
  assert.equal(audit.parsedKernels[1]?.name, "overflow_scale");
  assert.equal(audit.parsedKernels[1]?.staticThreadgroupBytes, 32784);
  assert.equal(audit.diagnostics.length, 1);
  assert.equal(audit.diagnostics[0]?.reason, "Threadgroup storage exceeds 32 KiB");
  // Physical line 13 in the unspliced CRLF file is `threadgroup T tile[N];`
  assert.equal(audit.diagnostics[0]?.line, 13);
});

test("comments, C++14 digit separators, and string literals are stripped without masking unterminated tokens", () => {
  const cleanSource = [
    "// [[max_total_threads_per_threadgroup(64)]] \\",
    "   spliced single-line comment text",
    "/* multi-line block comment",
    "   #define BROKEN_DIRECTIVE 999999",
    "   kernel void phantom() {} */",
    "#pragma METAL internals : enable",
    "kernel void literal_safe(device uint* out [[buffer(0)]]) {",
    '  const constant char* msg = "[[threadgroup(0)]] /* not a comment */ //";',
    "  constexpr int kBytes = 1'024;",
    "  threadgroup uchar scratch[kBytes];",
    "  out[0] = uint(msg[0]) + uint(scratch[0]);",
    "}",
  ].join("\n");

  const res = auditMetalTranslationUnit(cleanSource);
  assert.equal(res.safe, true);
  assert.deepEqual(res.kernels, ["literal_safe"]);
  assert.equal(res.parsedKernels[0]?.staticThreadgroupBytes, 1024);

  const badComment = auditMetalTranslationUnit("kernel void ok() {}\n/* starts on line 2\nand never closes");
  assert.equal(badComment.safe, false);
  assert.deepEqual(badComment.diagnostics, [{ line: 2, precision: "line", reason: "Unterminated comment" }]);

  const badString = auditMetalTranslationUnit('kernel void ok() {\n  const char* s = "line 2 unclosed;\n}\n');
  assert.equal(badString.safe, false);
  assert.equal(badString.diagnostics[0]?.line, 2);
  assert.equal(badString.diagnostics[0]?.reason, "Unterminated literal");
});

test("#if/#elif/#else branch scopes allow mutually exclusive attributes while catching same-branch duplicates", () => {
  assert.equal(branchesOverlap([{ forkId: 1, arm: 0 }], [{ forkId: 1, arm: 1 }]), false);
  assert.equal(branchesOverlap([{ forkId: 1, arm: 0 }], [{ forkId: 1, arm: 0 }]), true);
  assert.equal(branchesOverlap([], [{ forkId: 1, arm: 0 }]), true);

  const mutuallyExclusive = [
    "#ifdef FAST_VARIANT",
    "[[max_total_threads_per_threadgroup(256)]]",
    "#elif defined(MEDIUM_VARIANT)",
    "[[max_total_threads_per_threadgroup(128)]]",
    "#else",
    "[[max_total_threads_per_threadgroup(64)]]",
    "#endif",
    "kernel void branched_kernel(",
    "#ifdef FAST_VARIANT",
    "    threadgroup float* shmem [[threadgroup(0)]],",
    "#else",
    "    threadgroup half* shmem [[threadgroup(0)]],",
    "#endif",
    "    device float* out [[buffer(0)]]) {",
    "#if 0",
    "  threadgroup float4 impossible_dead_overflow[4096];",
    "#endif",
    "#ifdef FAST_VARIANT",
    "  threadgroup float tile_a[4096];", // 16,384 bytes
    "#else",
    "  threadgroup float tile_b[4096];", // 16,384 bytes (exclusive with tile_a!)
    "#endif",
    "  out[0] = float(shmem[0]);",
    "}",
  ].join("\n");

  const okAudit = auditMetalTranslationUnit(mutuallyExclusive, { 0: 16384 });
  assert.equal(okAudit.safe, true);
  assert.deepEqual(okAudit.kernels, ["branched_kernel"]);
  // 16,384 (slot 0) + max(16,384, 16,384) = 32,768 bytes <= 32,768!
  assert.equal(okAudit.parsedKernels[0]?.staticThreadgroupBytes, 32768);

  const sameBranchDup = [
    "#ifdef FAST_VARIANT",
    "[[max_total_threads_per_threadgroup(256)]]",
    "[[max_total_threads_per_threadgroup(128)]]",
    "#else",
    "[[max_total_threads_per_threadgroup(64)]]",
    "#endif",
    "kernel void bad_same_arm() {}",
  ].join("\n");
  const dupRes = auditMetalTranslationUnit(sameBranchDup);
  assert.equal(dupRes.safe, false);
  assert.ok(dupRes.errors.includes("Invalid or duplicate threadgroup size"));

  const outerPlusInnerDup = [
    "[[max_total_threads_per_threadgroup(64)]]",
    "#ifdef FAST_VARIANT",
    "[[max_total_threads_per_threadgroup(128)]]",
    "#endif",
    "kernel void bad_coexisting_arm() {}",
  ].join("\n");
  assert.equal(auditMetalLibraryLoadSafety(outerPlusInnerDup).safe, false);

  const unclosedIf = auditMetalTranslationUnit("#ifdef MISSING_ENDIF\nkernel void k() {}");
  assert.equal(unclosedIf.safe, false);
  assert.ok(unclosedIf.errors.includes("Unterminated preprocessor conditional"));
});

test("templated kernels, instantiate_kernel, pointer aliases, and dynamic threadgroup allocations are audited accurately", () => {
  const templatedShader = [
    "#include <metal_stdlib>",
    "using namespace metal;",
    "template <typename T>",
    "struct Pair { T a; T b; };",
    "template <typename T, typename AccT = T, int WM = 2, int WN = 2>",
    "[[kernel, max_total_threads_per_threadgroup(WM * WN * 32)]] void norm_kernel(",
    "    const device T* src [[buffer(0)]],",
    "    device T* dst [[buffer(1)]],",
    "    uint lid [[thread_position_in_threadgroup]]) {",
    "  constexpr int kSimd = 32;",
    "  typedef AccT Accumulator;",
    "  threadgroup Accumulator shared_sums[WM * WN * kSimd] = {0};",
    "  threadgroup const Accumulator* alias_ptr = shared_sums + lid;",
    "  threadgroup Accumulator* ptr_ring[4];", // 4 * 8 = 32 bytes of pointers in threadgroup memory
    "  ptr_ring[0] = shared_sums;",
    "  dst[lid] = T(*alias_ptr + ptr_ring[0][0]);",
    "}",
    'instantiate_kernel("norm_f16", norm_kernel, half)',
    'instantiate_kernel("norm_f32", norm_kernel, float, float, 4, 2)',
    "template <typename T, int DYN_EXTENT>",
    "kernel void uninstantiated_dynamic(device T* out [[buffer(0)]]) {",
    "  threadgroup Pair<T> pair_tile[16];",
    "  threadgroup float dyn_tile[DYN_EXTENT];",
    "  out[0] = T(dyn_tile[0]);",
    "}",
  ].join("\n");

  const res = auditMetalTranslationUnit(templatedShader);
  assert.equal(res.safe, false);
  // Both instantiated kernels validate cleanly even though uninstantiated_dynamic has template-dependent allocations!
  assert.deepEqual(res.kernels, ["norm_f16", "norm_f32"]);
  const f16 = res.parsedKernels.find((k) => k.name === "norm_f16");
  const f32 = res.parsedKernels.find((k) => k.name === "norm_f32");
  const dyn = res.parsedKernels.find((k) => k.name === "uninstantiated_dynamic");
  assert.ok(f16 && f32 && dyn);
  // norm_f16: half[128] = 256 bytes + 4 * 8 pointer array (32 bytes, 8-byte aligned) = 288 bytes
  assert.equal(f16.staticThreadgroupBytes, 288);
  assert.deepEqual(f16.sizeAttributes[0]?.resolvedThreads, [128]);
  // norm_f32: float[256] = 1024 bytes + 32 bytes = 1056 bytes; WM*WN*32 = 256 threads
  assert.equal(f32.staticThreadgroupBytes, 1056);
  assert.deepEqual(f32.sizeAttributes[0]?.resolvedThreads, [256]);
  assert.equal(dyn.safe, false);
  assert.equal(dyn.allocations.length, 2);
  assert.ok(dyn.allocations.every((a) => a.dynamic && a.bytes === null));
  assert.equal(res.diagnostics.length, 2);
  assert.ok(res.diagnostics.every((d) => d.reason.startsWith("Dynamic or template-dependent threadgroup allocation:")));
});

test(">32 KiB static threadgroup limits and duplicate [[threadgroup(N)]] slot reservations fail closed", () => {
  assert.equal(mslTypeStorageBytes("bfloat16_t"), 2);
  assert.equal(mslTypeStorageBytes("float3"), 16);
  assert.equal(mslTypeStorageBytes("packed_float3"), 12);
  assert.equal(mslTypeStorageBytes("half4x4"), 32);
  assert.equal(mslTypeStorageBytes("complex_t<float>"), 8);
  assert.equal(evalMslConstInt(preprocessAndLexMsl("(16 / sizeof(half)) * 32").tokens, new Map()), 256);
  assert.equal(scanMslDeclarations("template <typename T> [[kernel]] void k(device T* x [[buffer(0)]]) {}").primaryDefs.length, 1);

  const exact32KiB = "kernel void exact_limit() { threadgroup float4 a[1024]; threadgroup half4 b[2048]; }";
  const exactRes = auditMetalTranslationUnit(exact32KiB);
  assert.equal(exactRes.safe, true);
  assert.equal(exactRes.parsedKernels[0]?.staticThreadgroupBytes, 32768);

  const over32KiB = "kernel void over_limit() { threadgroup float4 a[1024]; threadgroup half4 b[2048]; threadgroup uchar extra[1]; }";
  const overRes = auditMetalTranslationUnit(over32KiB);
  assert.equal(overRes.safe, false);
  assert.deepEqual(overRes.errors, ["Threadgroup storage exceeds 32 KiB"]);

  const multiSlotOk = "kernel void two_slots(threadgroup float* a [[threadgroup(0)]], threadgroup half* b [[threadgroup(1)]]) {}";
  assert.equal(auditMetalLibraryLoadSafety(multiSlotOk, { 0: 16384, 1: 16384 }).safe, true);
  assert.equal(auditMetalLibraryLoadSafety(multiSlotOk, { 0: 16384, 1: 16385 }).safe, false);

  const dupSlotZero = "kernel void dup_slot(threadgroup float* a [[threadgroup(0)]], threadgroup half* b [[threadgroup(0)]]) {}";
  const dupSlotRes = auditMetalTranslationUnit(dupSlotZero, { 0: 1024 });
  assert.equal(dupSlotRes.safe, false);
  assert.deepEqual(dupSlotRes.errors, ["Invalid or duplicate threadgroup reservation"]);
});

test("real 140-shader native corpus parses and audits real MLX and ggml kernels without line-splice halts", {
  skip: hasRealCorpus ? false : `Native shader build corpus not present at ${defaultCorpus}`,
}, async () => {
  const axpbyPath = join(defaultCorpus, "orvlet-engine/.build/checkouts/mlx-swift/Source/Cmlx/mlx/examples/cmake_extension/axpby/axpby.metal");
  const axpbyAudit = auditMetalTranslationUnit(await readFile(axpbyPath, "utf8"));
  assert.equal(axpbyAudit.safe, true);
  assert.equal(axpbyAudit.kernels.length, 8);
  assert.ok(axpbyAudit.kernels.includes("axpby_general_float32"));
  assert.ok(axpbyAudit.kernels.includes("axpby_contiguous_bfloat16"));

  const { stdout } = await exec(
    process.execPath,
    ["scripts/audit-metal-shaders.mjs", "--json", defaultCorpus],
    { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 },
  );
  const report = JSON.parse(stdout) as {
    summary: { fileCount: number; entrypointCount: number; validatedKernelCount: number; cleanFileCount: number; flaggedFileCount: number };
    files: { path: string; safe: boolean; validatedKernels: string[]; diagnostics: { line: number; reason: string }[] }[];
  };

  assert.equal(report.summary.fileCount, 140);
  assert.equal(report.summary.entrypointCount, 297);
  assert.ok(report.summary.validatedKernelCount >= 17000);
  assert.ok(report.summary.cleanFileCount >= 65);
  assert.equal(report.summary.cleanFileCount + report.summary.flaggedFileCount, 140);

  const allReasons = report.files.flatMap((f) => f.diagnostics.map((d) => d.reason));
  assert.ok(!allReasons.includes("Unsupported line splice"));
  assert.ok(!allReasons.includes("Unsupported translation unit"));
  // The pinned corpus's largest static threadgroup footprint is exactly 32 KiB
  // (ggml kernel_fwht_*_8192), so no kernel exceeds the limit; the >32 KiB
  // guard itself is covered by the synthetic unit test above. Here the audit
  // must still surface real findings (dynamic/template-dependent allocations)
  // to prove it actually inspected the corpus.
  assert.ok(allReasons.some((reason) => reason.startsWith("Dynamic or template-dependent threadgroup allocation")));
});
