// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Standalone proof harness for the MTP head admission rows (2010 nemotron_h, 2011 glm5_next,
// 2013 qwen4_exp). Compiled with plain `swiftc` against CoreFailure, NativeSafetensorsHeaders and
// NativeMTPHeadAdmission; it writes three tiny synthetic checkpoints whose tensor names and shapes
// follow the published packs, then plans them and checks the refusals.

import Foundation

struct Failure: Error, CustomStringConvertible { let description: String }

/// One safetensors file: 8-byte little-endian header length, space-padded JSON header, payloads.
func write(_ tensors: [String: (dtype: String, shape: [Int])], to directory: URL) throws {
  try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  var header: [String: Any] = [:]
  var payload = Data()
  for name in tensors.keys.sorted() {
    let tensor = tensors[name]!
    let count = tensor.shape.reduce(1, *)
    let width = tensor.dtype == "F32" ? 4 : 2
    let bytes = Data(repeating: 0, count: count * width)
    header[name] = ["dtype": tensor.dtype, "shape": tensor.shape,
      "data_offsets": [payload.count, payload.count + bytes.count]]
    payload.append(bytes)
  }
  var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
  while (json.count + 8) % 8 != 0 { json.append(0x20) }
  var length = UInt64(json.count)
  var file = Data()
  withUnsafeBytes(of: &length) { file.append(contentsOf: $0) }
  file.append(json)
  file.append(payload)
  try file.write(to: directory.appendingPathComponent("model.safetensors"))
}

func bf16(_ shape: [Int]) -> (String, [Int]) { ("BF16", shape) }

func nemotronTensors(hidden: Int, kvHeads: Int, headDim: Int, experts: Int) -> [String: (String, [Int])] {
  var tensors: [String: (String, [Int])] = [:]
  let inner = 2 * hidden
  for (index, kind) in ["attention", "moe"].enumerated() {
    let prefix = "mtp.layers.\(index)."
    tensors[prefix + "norm.weight"] = bf16([hidden])
    if kind == "attention" {
      tensors["mtp.layers.0.enorm.weight"] = bf16([hidden])
      tensors["mtp.layers.0.hnorm.weight"] = bf16([hidden])
      tensors["mtp.layers.0.eh_proj.weight"] = bf16([hidden, inner])
      tensors[prefix + "mixer.q_proj.weight"] = bf16([kvHeads * headDim, hidden])
      tensors[prefix + "mixer.k_proj.weight"] = bf16([kvHeads * headDim, hidden])
      tensors[prefix + "mixer.v_proj.weight"] = bf16([kvHeads * headDim, hidden])
      tensors[prefix + "mixer.o_proj.weight"] = bf16([hidden, kvHeads * headDim])
    } else {
      tensors[prefix + "mixer.gate.weight"] = bf16([experts, hidden])
      tensors[prefix + "mixer.gate.e_score_correction_bias"] = ("F32", [experts])
      for expert in 0 ..< experts {
        tensors[prefix + "mixer.experts.\(expert).up_proj.weight"] = bf16([inner, hidden])
        tensors[prefix + "mixer.experts.\(expert).down_proj.weight"] = bf16([hidden, inner])
      }
      tensors[prefix + "mixer.shared_experts.up_proj.weight"] = bf16([inner, hidden])
      tensors[prefix + "mixer.shared_experts.down_proj.weight"] = bf16([hidden, inner])
    }
  }
  tensors["mtp.layers.1.final_layernorm.weight"] = bf16([hidden])
  return tensors
}

func glmTensors(layers: Int, experts: Int, hidden: Int, kvHeads: Int, headDim: Int) -> [String: (String, [Int])] {
  let prefix = "model.language_model.layers.\(layers)."
  var tensors: [String: (String, [Int])] = [
    prefix + "enorm.weight": bf16([hidden]),
    prefix + "hnorm.weight": bf16([hidden]),
    prefix + "eh_proj.weight": bf16([hidden, 2 * hidden]),
    prefix + "input_layernorm.weight": bf16([hidden]),
    prefix + "post_attention_layernorm.weight": bf16([hidden]),
    prefix + "self_attn.q_a_proj.weight": bf16([hidden, hidden]),
    prefix + "self_attn.q_a_layernorm.weight": bf16([hidden]),
    prefix + "self_attn.q_b_proj.weight": bf16([kvHeads * headDim, hidden]),
    prefix + "self_attn.kv_a_proj_with_mqa.weight": bf16([hidden / 2, hidden]),
    prefix + "self_attn.kv_a_layernorm.weight": bf16([hidden / 2]),
    prefix + "self_attn.kv_b_proj.weight": bf16([kvHeads * headDim * 2, hidden / 2]),
    prefix + "self_attn.o_proj.weight": bf16([hidden, kvHeads * headDim]),
    prefix + "self_attn.indexer.wk.weight": bf16([headDim, hidden]),
    prefix + "self_attn.indexer.wq_b.weight": bf16([headDim, hidden]),
    prefix + "self_attn.indexer.weights_proj.weight": bf16([1, hidden]),
    prefix + "self_attn.indexer.k_norm.weight": bf16([headDim]),
    prefix + "self_attn.indexer.k_norm.bias": bf16([headDim]),
    prefix + "self_attn.indexer.index_kpool_compress_ape": bf16([headDim]),
    prefix + "self_attn.indexer.index_kpool_compress_gate": bf16([headDim]),
    prefix + "mlp.gate.weight": bf16([experts, hidden]),
    prefix + "mlp.gate.e_score_correction_bias": ("F32", [experts]),
    prefix + "mlp.shared_experts.gate_proj.weight": bf16([2 * hidden, hidden]),
    prefix + "mlp.shared_experts.up_proj.weight": bf16([2 * hidden, hidden]),
    prefix + "mlp.shared_experts.down_proj.weight": bf16([hidden, 2 * hidden]),
    prefix + "shared_head.norm.weight": bf16([hidden]),
  ]
  for expert in 0 ..< experts {
    tensors[prefix + "mlp.experts.\(expert).gate_proj.weight"] = bf16([2 * hidden, hidden])
    tensors[prefix + "mlp.experts.\(expert).up_proj.weight"] = bf16([2 * hidden, hidden])
    tensors[prefix + "mlp.experts.\(expert).down_proj.weight"] = bf16([hidden, 2 * hidden])
  }
  return tensors
}

func qwenTensors(hidden: Int, hc: Int, experts: Int, kvHeads: Int, headDim: Int) -> [String: (String, [Int])] {
  let prefix = "mtp.layers.0."
  var tensors: [String: (String, [Int])] = [
    "mtp.fc_hidden.weight": bf16([hidden, hidden]),
    "mtp.fc_embedding.weight": bf16([hidden, hidden]),
    "mtp.pre_fc_norm_hidden.weight": bf16([hidden * hc]),
    "mtp.pre_fc_norm_embedding.weight": bf16([hidden]),
    "mtp.hyper_connection_mixer.hc_norm.weight": bf16([hidden]),
    "mtp.hyper_connection_mixer.input_mix_weight_down.weight": bf16([hc, hidden]),
    "mtp.hyper_connection_mixer.input_mix_weight_up.weight": bf16([hc, hidden]),
    prefix + "self_attn.q_proj.weight": bf16([kvHeads * headDim, hidden]),
    prefix + "self_attn.k_proj.weight": bf16([kvHeads * headDim, hidden]),
    prefix + "self_attn.v_proj.weight": bf16([kvHeads * headDim, hidden]),
    prefix + "self_attn.o_proj.weight": bf16([hidden, kvHeads * headDim]),
    prefix + "self_attn.q_norm.weight": bf16([headDim]),
    prefix + "self_attn.k_norm.weight": bf16([headDim]),
    prefix + "self_attn.indexer.index_qk_proj.weight": bf16([headDim, hidden]),
    prefix + "self_attn.indexer.q_layernorm.weight": bf16([hidden]),
    prefix + "self_attn.indexer.k_layernorm.weight": bf16([hidden]),
    prefix + "mlp.gate.weight": bf16([experts, hidden]),
    prefix + "mlp.shared_expert.gate_proj.weight": bf16([2 * hidden, hidden]),
    prefix + "mlp.shared_expert.up_proj.weight": bf16([2 * hidden, hidden]),
    prefix + "mlp.shared_expert.down_proj.weight": bf16([hidden, 2 * hidden]),
    prefix + "mlp.shared_expert_gate.weight": bf16([1, hidden]),
    prefix + "mlp.experts.gate_up_proj": bf16([experts, 4 * hidden, hidden]),
    prefix + "mlp.experts.down_proj": bf16([experts, hidden, 2 * hidden]),
    prefix + "attn_hyper_connection.block_inject_weight.weight": bf16([hc, hidden]),
    prefix + "attn_hyper_connection.hc_norm.weight": bf16([hidden]),
    prefix + "attn_hyper_connection.input_mix_weight_down.weight": bf16([hc, hidden]),
    prefix + "attn_hyper_connection.input_mix_weight_up.weight": bf16([hc, hidden]),
    prefix + "mlp_hyper_connection.block_inject_weight.weight": bf16([hc, hidden]),
    prefix + "mlp_hyper_connection.hc_norm.weight": bf16([hidden]),
    prefix + "mlp_hyper_connection.input_mix_weight_down.weight": bf16([hc, hidden]),
    prefix + "mlp_hyper_connection.input_mix_weight_up.weight": bf16([hc, hidden]),
  ]
  return tensors
}

func main() throws -> [String: Any] {
  guard CommandLine.arguments.count >= 2 else { throw Failure(description: "usage: harness <scratch>") }
  let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
  let hidden = 64, vocab = 128, kvHeads = 4, headDim = 16

  let nemotronConfig: [String: Any] = ["model_type": "nemotron_h", "hidden_size": hidden,
    "vocab_size": vocab, "num_attention_heads": kvHeads, "num_key_value_heads": kvHeads,
    "head_dim": headDim, "n_routed_experts": 4,
    "n_shared_experts": 1, "num_experts_per_tok": 2, "mtp_layers_block_type": ["attention", "moe"],
    "num_nextn_predict_layers": 1]
  let glmConfig: [String: Any] = ["model_type": "glm5_next",
    "text_config": ["model_type": "glm5_next_text", "hidden_size": hidden, "vocab_size": vocab,
      "num_hidden_layers": 2, "num_nextn_predict_layers": 1, "n_routed_experts": 2,
      "num_key_value_heads": kvHeads, "head_dim": headDim, "num_attention_heads": kvHeads,
      "kv_lora_rank": 32, "qk_rope_head_dim": 0]]
  let qwenConfig: [String: Any] = ["model_type": "qwen4_exp",
    "text_config": ["model_type": "qwen4_exp_text", "hidden_size": hidden, "vocab_size": vocab,
      "num_hidden_layers": 2, "mtp_num_hidden_layers": 1, "hc_count": 4, "n_routed_experts": 2,
      "num_attention_heads": kvHeads, "num_key_value_heads": kvHeads, "head_dim": headDim]]
  let cases: [(String, [String: Any], [String: (String, [Int])])] = [
    ("nemotron", nemotronConfig, nemotronTensors(hidden: hidden, kvHeads: kvHeads, headDim: headDim, experts: 4)),
    ("glm", glmConfig, glmTensors(layers: 2, experts: 2, hidden: hidden, kvHeads: kvHeads, headDim: headDim)),
    ("qwen", qwenConfig, qwenTensors(hidden: hidden, hc: 4, experts: 2, kvHeads: kvHeads, headDim: headDim)),
  ]

  var result: [String: Any] = [:]
  for (name, config, tensors) in cases {
    let directory = root.appendingPathComponent(name, isDirectory: true)
    try write(tensors, to: directory)
    guard let plan = try NativeMTPHeadAdmission.plan(directory: directory, configuration: config) else {
      throw Failure(description: "\(name): no head was planned")
    }
    guard plan.complete else {
      throw Failure(description: "\(name): complete head reported missing \(plan.missing)")
    }
    let stored = try NativeSafetensorsHeaders.index(in: directory).values.reduce(0) { $0 + $1.1.byteCount }
    guard plan.residentBytes == stored else {
      throw Failure(description: "\(name): priced \(plan.residentBytes) of \(stored) stored head bytes")
    }
    result[name] = ["family": plan.family.rawValue, "tensors": plan.tensors.count,
      "residentBytes": plan.residentBytes, "cacheBytesPerToken": plan.cacheBytesPerToken,
      "blocks": plan.blocks.map { "\($0.index):\($0.kind)" }, "proposals": plan.proposals]
  }

  // Dropping one tensor must be named, and requireComplete must refuse.
  let broken = root.appendingPathComponent("nemotron-broken", isDirectory: true)
  var brokenTensors = nemotronTensors(hidden: hidden, kvHeads: kvHeads, headDim: headDim, experts: 4)
  brokenTensors.removeValue(forKey: "mtp.layers.1.mixer.experts.3.down_proj.weight")
  try write(brokenTensors, to: broken)
  let partial = try NativeMTPHeadAdmission.plan(directory: broken, configuration: nemotronConfig)
  guard partial?.missing == ["mtp.layers.1.mixer.experts.3.down_proj.weight"] else {
    throw Failure(description: "a missing expert was not named: \(partial?.missing ?? [])")
  }
  do {
    _ = try NativeMTPHeadAdmission.requireComplete(partial!)
    throw Failure(description: "an incomplete head passed requireComplete")
  } catch let failure as CoreFailure {
    guard failure.code == "invalid_model" else { throw failure }
  }

  // A stacked expert tensor with the wrong expert count must be refused.
  let wrongQwen = root.appendingPathComponent("qwen-wrong", isDirectory: true)
  var wrongTensors = qwenTensors(hidden: hidden, hc: 4, experts: 2, kvHeads: kvHeads, headDim: headDim)
  wrongTensors["mtp.layers.0.mlp.experts.gate_up_proj"] = ("BF16", [8, 4 * hidden, hidden])
  try write(wrongTensors, to: wrongQwen)
  do {
    _ = try NativeMTPHeadAdmission.plan(directory: wrongQwen, configuration: qwenConfig)
    throw Failure(description: "a stacked expert count mismatch was accepted")
  } catch let failure as CoreFailure {
    guard failure.code == "invalid_model" else { throw failure }
  }

  // A config with no head declares none: the planner must stay out of the way.
  let plain: [String: Any] = ["model_type": "qwen3", "hidden_size": hidden, "vocab_size": vocab]
  guard try NativeMTPHeadAdmission.plan(directory: root.appendingPathComponent("nemotron"),
    configuration: plain) == nil else {
    throw Failure(description: "an unrelated family produced an MTP plan")
  }

  result["refusals"] = ["missingExpertNamed": true, "incompleteHeadRefused": true,
                        "expertCountMismatchRefused": true, "unrelatedFamilyIgnored": true]

  // Optional: a header-only replica of a published shard (sparse file, no payload bytes). This is
  // how the planner is checked against the real tensor names and shapes without the weights.
  if CommandLine.arguments.count >= 3 {
    let published = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
    let configData = try Data(contentsOf: published.appendingPathComponent("config.json"))
    let config = try JSONSerialization.jsonObject(with: configData) as? [String: Any] ?? [:]
    guard let plan = try NativeMTPHeadAdmission.plan(directory: published, configuration: config) else {
      throw Failure(description: "the published config produced no plan")
    }
    let key = CommandLine.arguments.count >= 4 ? CommandLine.arguments[3] : "publishedNemotron"
    result[key] = ["family": plan.family.rawValue, "complete": plan.complete,
      "tensors": plan.tensors.count, "missing": plan.missing.count,
      "residentBytes": plan.residentBytes, "cacheBytesPerToken": plan.cacheBytesPerToken,
      "firstMissing": Array(plan.missing.prefix(3))] as [String: Any]
  }
  return result
}

do {
  let result = try main()
  let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys, .prettyPrinted])
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
} catch {
  FileHandle.standardError.write(Data("FAIL: \(error)\n".utf8))
  exit(1)
}
