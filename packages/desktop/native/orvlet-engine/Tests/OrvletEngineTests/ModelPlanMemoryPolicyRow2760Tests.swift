import Foundation
import Testing
@testable import OrvletEngine

@Suite struct ModelPlanMemoryPolicyRow2760Tests {
  @Test func flatGqaForecastMatchesNativeCacheAndFallbackBudgetComponents() throws {
    // Exact shape from the retained official Qwen3-0.6B config; no model weights are loaded.
    let geometry = try KVCacheGeometry(config: ["model_type": "qwen3", "hidden_size": 1024,
      "head_dim": 128, "num_hidden_layers": 28, "num_attention_heads": 16,
      "num_key_value_heads": 8, "max_position_embeddings": 40960])
    let cache = geometry.cost(.float16)
    #expect(try cache.bytes(tokens: 4096) == 469_762_048)
    #expect(try cache.bytes(tokens: 8192) == 939_524_096)
    let modelOverhead: UInt64 = 512 << 20
    #expect(modelOverhead + NativeTurnAdmissionPlan.workingBytes == 3 << 30)
    let required = try cache.bytes(tokens: 4096) + 335_450_584 + modelOverhead + NativeTurnAdmissionPlan.workingBytes
    #expect(required == 4_026_438_104)
    print("row2760-memory-policy: kv4096=469762048 kv8192=939524096 allowance=3221225472 required4096=\(required)")
  }
  @Test func retainedLargeHeaderMatchesTheExistingNativeMlaCacheAdapter() throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ROW2760_HEADER_FILE"] else {
      print("skipped: ORVLET_ROW2760_HEADER_FILE required for actual large-model header comparison")
      return
    }
    let metadata = try GGUFModelMetadata.inspect(URL(fileURLWithPath: path))
    #expect(metadata.architecture == "mistral-large4")
    #expect(metadata.kvBytesPerToken == 156_672)
    #expect(metadata.recurrentStateBytes == 0 && metadata.draftLayers == 0)
    print("row2760-large-native-header: architecture=\(metadata.architecture) kvBytesPerToken=\(metadata.kvBytesPerToken) context=\(metadata.contextTokens)")
  }

}
