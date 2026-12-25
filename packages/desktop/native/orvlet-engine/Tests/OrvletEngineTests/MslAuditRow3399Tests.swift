// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for the full row 3399
// MSL audit, mirroring the shared TypeScript reference in
// `packages/shared/test/council-r6-seat3-msl-parser.test.ts` (the real
// 140-shader corpus test is skipped: it needs the native build corpus).

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct MslAuditRow3399Tests {
  @Test func lineSplicedMacrosExpand() {
    let source = [
      "#include <metal_stdlib>",
      "using namespace metal;",
      "#define BLOCK_DIM \\",
      "  (32 * \\",
      "   4)",
      "#define DECL_KERNEL(prefix, suffix, ...) \\",
      "  template [[host_name(#prefix \"_\" #suffix)]] \\",
      "  [[kernel]] decltype(tpl_##suffix<__VA_ARGS__>) tpl_##suffix<__VA_ARGS__>;",
      "template <typename T, int N>",
      "[[kernel, max_total_threads_per_threadgroup(BLOCK_DIM)]] void tpl_scale(",
      "    device T* out [[buffer(0)]],",
      "    uint gid [[thread_position_in_grid]]) {",
      "  threadgroup T tile[N];",
      "  tile[0] = out[gid];",
      "}",
      "DECL_KERNEL(vec, scale, float4, 256)",
      "DECL_KERNEL(overflow, scale, float4, 2049)",
    ].joined(separator: "\r\n")

    let audit = auditMetalTranslationUnit3399(source)
    #expect(!audit.safe)
    #expect(audit.kernels == ["vec_scale"])
    #expect(audit.parsedKernels.count == 2)
    #expect(audit.parsedKernels[0].name == "vec_scale")
    #expect(audit.parsedKernels[0].staticThreadgroupBytes == 4096)
    #expect(audit.parsedKernels[0].sizeAttributes.first?.resolvedThreads == [128])
    #expect(audit.parsedKernels[1].name == "overflow_scale")
    #expect(audit.parsedKernels[1].staticThreadgroupBytes == 32784)
    #expect(audit.diagnostics.count == 1)
    #expect(audit.diagnostics.first?.reason == "Threadgroup storage exceeds 32 KiB")
    #expect(audit.diagnostics.first?.line == 13)
  }

  @Test func commentsAndLiteralsStripped() {
    let cleanSource = [
      "// [[max_total_threads_per_threadgroup(64)]] \\",
      "   spliced single-line comment text",
      "/* multi-line block comment",
      "   #define BROKEN_DIRECTIVE 999999",
      "   kernel void phantom() {} */",
      "#pragma METAL internals : enable",
      "kernel void literal_safe(device uint* out [[buffer(0)]]) {",
      "  const constant char* msg = \"[[threadgroup(0)]] /* not a comment */ //\";",
      "  constexpr int kBytes = 1'024;",
      "  threadgroup uchar scratch[kBytes];",
      "  out[0] = uint(msg[0]) + uint(scratch[0]);",
      "}",
    ].joined(separator: "\n")

    let res = auditMetalTranslationUnit3399(cleanSource)
    #expect(res.safe)
    #expect(res.kernels == ["literal_safe"])
    #expect(res.parsedKernels.first?.staticThreadgroupBytes == 1024)

    let badComment = auditMetalTranslationUnit3399("kernel void ok() {}\n/* starts on line 2\nand never closes")
    #expect(!badComment.safe)
    #expect(badComment.diagnostics == [MslDiagnostic3399(line: 2, precision: "line", reason: "Unterminated comment", kernel: nil)])

    let badString = auditMetalTranslationUnit3399("kernel void ok() {\n  const char* s = \"line 2 unclosed;\n}\n")
    #expect(!badString.safe)
    #expect(badString.diagnostics.first?.line == 2)
    #expect(badString.diagnostics.first?.reason == "Unterminated literal")
  }

  @Test func branchScopesAllowExclusiveAttributes() {
    #expect(!branchesOverlap3399([.init(forkId: 1, arm: 0)], [.init(forkId: 1, arm: 1)]))
    #expect(branchesOverlap3399([.init(forkId: 1, arm: 0)], [.init(forkId: 1, arm: 0)]))
    #expect(branchesOverlap3399([], [.init(forkId: 1, arm: 0)]))

    let mutuallyExclusive = [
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
      "  threadgroup float tile_a[4096];",
      "#else",
      "  threadgroup float tile_b[4096];",
      "#endif",
      "  out[0] = float(shmem[0]);",
      "}",
    ].joined(separator: "\n")

    let okAudit = auditMetalTranslationUnit3399(mutuallyExclusive, [0: 16384])
    #expect(okAudit.safe)
    #expect(okAudit.kernels == ["branched_kernel"])
    #expect(okAudit.parsedKernels.first?.staticThreadgroupBytes == 32768)

    let sameBranchDup = [
      "#ifdef FAST_VARIANT",
      "[[max_total_threads_per_threadgroup(256)]]",
      "[[max_total_threads_per_threadgroup(128)]]",
      "#else",
      "[[max_total_threads_per_threadgroup(64)]]",
      "#endif",
      "kernel void bad_same_arm() {}",
    ].joined(separator: "\n")
    let dupRes = auditMetalTranslationUnit3399(sameBranchDup)
    #expect(!dupRes.safe)
    #expect(dupRes.errors.contains("Invalid or duplicate threadgroup size"))

    let outerPlusInnerDup = [
      "[[max_total_threads_per_threadgroup(64)]]",
      "#ifdef FAST_VARIANT",
      "[[max_total_threads_per_threadgroup(128)]]",
      "#endif",
      "kernel void bad_coexisting_arm() {}",
    ].joined(separator: "\n")
    #expect(!auditMetalLibraryLoadSafety3399(outerPlusInnerDup).safe)

    let unclosedIf = auditMetalTranslationUnit3399("#ifdef MISSING_ENDIF\nkernel void k() {}")
    #expect(!unclosedIf.safe)
    #expect(unclosedIf.errors.contains("Unterminated preprocessor conditional"))
  }

  @Test func templatedKernelsAndDynamicAllocations() {
    let templatedShader = [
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
      "  threadgroup Accumulator* ptr_ring[4];",
      "  ptr_ring[0] = shared_sums;",
      "  dst[lid] = T(*alias_ptr + ptr_ring[0][0]);",
      "}",
      "instantiate_kernel(\"norm_f16\", norm_kernel, half)",
      "instantiate_kernel(\"norm_f32\", norm_kernel, float, float, 4, 2)",
      "template <typename T, int DYN_EXTENT>",
      "kernel void uninstantiated_dynamic(device T* out [[buffer(0)]]) {",
      "  threadgroup Pair<T> pair_tile[16];",
      "  threadgroup float dyn_tile[DYN_EXTENT];",
      "  out[0] = T(dyn_tile[0]);",
      "}",
    ].joined(separator: "\n")

    let res = auditMetalTranslationUnit3399(templatedShader)
    #expect(!res.safe)
    #expect(res.kernels == ["norm_f16", "norm_f32"])
    let f16 = res.parsedKernels.first { $0.name == "norm_f16" }
    let f32 = res.parsedKernels.first { $0.name == "norm_f32" }
    let dyn = res.parsedKernels.first { $0.name == "uninstantiated_dynamic" }
    #expect(f16 != nil && f32 != nil && dyn != nil)
    #expect(f16?.staticThreadgroupBytes == 288)
    #expect(f16?.sizeAttributes.first?.resolvedThreads == [128])
    #expect(f32?.staticThreadgroupBytes == 1056)
    #expect(f32?.sizeAttributes.first?.resolvedThreads == [256])
    #expect(dyn?.safe == false)
    #expect(dyn?.allocations.count == 2)
    #expect(dyn?.allocations.allSatisfy { $0.dynamic && $0.bytes == nil } == true)
    #expect(res.diagnostics.count == 2)
    #expect(res.diagnostics.allSatisfy { $0.reason.hasPrefix("Dynamic or template-dependent threadgroup allocation:") })
  }

  @Test func threadgroupLimitsAndSlotReservations() {
    #expect(mslTypeStorageBytes3399("bfloat16_t") == 2)
    #expect(mslTypeStorageBytes3399("float3") == 16)
    #expect(mslTypeStorageBytes3399("packed_float3") == 12)
    #expect(mslTypeStorageBytes3399("half4x4") == 32)
    #expect(mslTypeStorageBytes3399("complex_t<float>") == 8)
    let lexed = preprocessAndLexMsl3399("(16 / sizeof(half)) * 32")
    #expect(evalMslConstInt3399(lexed.tokens, [:]) == 256)
    #expect(scanMslDeclarations3399("template <typename T> [[kernel]] void k(device T* x [[buffer(0)]]) {}").primaryDefs.count == 1)

    let exact32KiB = "kernel void exact_limit() { threadgroup float4 a[1024]; threadgroup half4 b[2048]; }"
    let exactRes = auditMetalTranslationUnit3399(exact32KiB)
    #expect(exactRes.safe)
    #expect(exactRes.parsedKernels.first?.staticThreadgroupBytes == 32768)

    let over32KiB = "kernel void over_limit() { threadgroup float4 a[1024]; threadgroup half4 b[2048]; threadgroup uchar extra[1]; }"
    let overRes = auditMetalTranslationUnit3399(over32KiB)
    #expect(!overRes.safe)
    #expect(overRes.errors == ["Threadgroup storage exceeds 32 KiB"])

    let multiSlotOk = "kernel void two_slots(threadgroup float* a [[threadgroup(0)]], threadgroup half* b [[threadgroup(1)]]) {}"
    #expect(auditMetalLibraryLoadSafety3399(multiSlotOk, [0: 16384, 1: 16384]).safe)
    #expect(!auditMetalLibraryLoadSafety3399(multiSlotOk, [0: 16384, 1: 16385]).safe)

    let dupSlotZero = "kernel void dup_slot(threadgroup float* a [[threadgroup(0)]], threadgroup half* b [[threadgroup(0)]]) {}"
    let dupSlotRes = auditMetalTranslationUnit3399(dupSlotZero, [0: 1024])
    #expect(!dupSlotRes.safe)
    #expect(dupSlotRes.errors == ["Invalid or duplicate threadgroup reservation"])
  }
}
