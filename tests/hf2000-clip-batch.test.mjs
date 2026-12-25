// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const nativeRoot = new URL("../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/", import.meta.url);
const contract = readFileSync(new URL("HF2000CLIPCheckpoint.swift", nativeRoot), "utf8");
const model = readFileSync(new URL("NativeCLIPEmbeddingV153Row1044.swift", nativeRoot), "utf8");
const tokenizer = readFileSync(new URL("Images/CLIPTextEncoder.swift", nativeRoot), "utf8");

test("the native graph loads the original bias-free patch projection and trained scale", () => {
  assert.match(model, /kernelSize: IntOrPair\(patchSize\), stride: IntOrPair\(patchSize\), bias: false/);
  assert.match(model, /@ParameterInfo\(key: "logit_scale"\)/);
  assert.doesNotMatch(model, /if rawKey == "logit_scale"/);
  assert.match(model, /verify: \[\.all\]/);
  assert.match(model, /try HF2000CLIPCheckpoint\.inspectWeights/);
  assert.ok(model.indexOf("let geometry = try HF2000CLIPCheckpoint.Geometry") < model.indexOf("let text = try CLIPTextConfiguration"));
  assert.match(model, /textPooling\.position\(in: tokenIds\.map\(Int\.init\)\)/);
  assert.doesNotMatch(model, /tokenIds\.lastIndex/);
  assert.match(model, /tokenizer artifact set changed/);
});

test("production admission and tokenizer pooling pass CPU-only adversarial guards", { timeout: 120_000 }, () => {
  const directory = mkdtempSync(join(tmpdir(), "orvlet-clip-contract-"));
  try {
    const tokenizerStart = tokenizer.indexOf("final class CLIPTokenizer:");
    assert.ok(tokenizerStart >= 0);
    const program = `
import Foundation
struct CoreFailure: Error { let code: String; let message: String }
enum ImageModelFailure: Error { case invalidModel(String) }
${contract}
${tokenizer.slice(tokenizerStart)}

var passed = 0
func check(_ condition: @autoclosure () throws -> Bool, _ label: String) throws {
  guard try condition() else { throw CoreFailure(code: "test_failure", message: label) }
  passed += 1
}
func rejects(_ label: String, _ operation: () throws -> Void) throws {
  do { try operation() } catch { passed += 1; return }
  throw CoreFailure(code: "test_failure", message: "Accepted invalid input: " + label)
}
func config(textHidden: Int = 4, visionHidden: Int = 4, textLayers: Int = 1,
  visionLayers: Int = 1, patch: Int = 16, vocabulary: Int = 4, projection: Int = 4) -> [String: Any] {
  ["text_config": ["hidden_size": textHidden, "intermediate_size": textHidden * 4,
    "num_attention_heads": 1, "num_hidden_layers": textLayers, "vocab_size": vocabulary,
    "max_position_embeddings": 77, "hidden_act": "quick_gelu", "layer_norm_eps": 1e-5],
   "vision_config": ["hidden_size": visionHidden, "intermediate_size": visionHidden * 4,
    "num_attention_heads": 1, "num_hidden_layers": visionLayers, "image_size": 224,
    "patch_size": patch, "hidden_act": "quick_gelu", "layer_norm_eps": 1e-5],
   "projection_dim": projection]
}
func original(_ hidden: Int, _ vision: Int, _ layers: Int, _ patch: Int, _ projection: Int) throws -> HF2000CLIPCheckpoint.Geometry {
  var value = config(textHidden: hidden, visionHidden: vision, textLayers: 12,
    visionLayers: layers, patch: patch, vocabulary: 49408, projection: projection)
  var text = value["text_config"] as! [String: Any]
  text["num_attention_heads"] = hidden == 512 ? 8 : 12
  value["text_config"] = text
  var image = value["vision_config"] as! [String: Any]
  image["num_attention_heads"] = vision == 768 ? 12 : 16
  value["vision_config"] = image
  return try HF2000CLIPCheckpoint.Geometry(value)
}
func header(_ g: HF2000CLIPCheckpoint.Geometry, buffers: Bool = false,
  channelsLast: Bool = false, scaleType: String = "F32") -> ([String: Any], UInt64) {
  var shapes = HF2000CLIPCheckpoint.tensors(g, patchChannelsLast: channelsLast)
  if buffers { for (name, count) in HF2000CLIPCheckpoint.positionBuffers(g) { shapes[name] = [1, count] } }
  var result: [String: Any] = [:], cursor: UInt64 = 0
  for name in shapes.keys.sorted() {
    let dtype = name.hasSuffix("position_ids") ? "I64" : name == "logit_scale" ? scaleType : "F32"
    let width: UInt64 = dtype == "I64" ? 8 : dtype == "F32" ? 4 : 2
    let size = shapes[name]!.reduce(width) { $0 * UInt64($1) }
    result[name] = ["shape": shapes[name]!, "dtype": dtype, "data_offsets": [cursor, cursor + size]]
    cursor += size
  }
  return (result, cursor)
}
func inspect(_ g: HF2000CLIPCheckpoint.Geometry, badPosition: Bool = false,
  scale: Float = 2.6592, scaleType: String = "F32") throws {
  let (h, count) = header(g, buffers: true, scaleType: scaleType)
  var payload = Data(repeating: 0, count: Int(count))
  for (name, positions) in HF2000CLIPCheckpoint.positionBuffers(g) {
    let offset = ((h[name] as! [String: Any])["data_offsets"] as! [UInt64])[0]
    for position in 0..<positions {
      let value = UInt64(badPosition && position == 3 ? 2 : position)
      for byte in 0..<8 { payload[Int(offset) + position * 8 + byte] = UInt8(truncatingIfNeeded: value >> (byte * 8)) }
    }
  }
  let scaleOffset = ((h["logit_scale"] as! [String: Any])["data_offsets"] as! [UInt64])[0]
  let bits: UInt32 = scaleType == "F16" ? UInt32(Float16(scale).bitPattern)
    : scaleType == "BF16" ? scale.bitPattern >> 16 : scale.bitPattern
  let width = scaleType == "F32" ? 4 : 2
  for byte in 0..<width { payload[Int(scaleOffset) + byte] = UInt8(truncatingIfNeeded: bits >> (byte * 8)) }
  let bytes = try JSONSerialization.data(withJSONObject: h, options: [.sortedKeys])
  var file = Data((0..<8).map { UInt8(truncatingIfNeeded: UInt64(bytes.count) >> ($0 * 8)) })
  file.append(bytes); file.append(payload)
  let url = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("weights-test.safetensors")
  try file.write(to: url)
  try HF2000CLIPCheckpoint.inspectWeights(url, fileBytes: UInt64(file.count), geometry: g)
}

let g = try HF2000CLIPCheckpoint.Geometry(config())
let (good, count) = header(g)
try HF2000CLIPCheckpoint.validateHeader(good, dataBytes: count, geometry: g)
try check(HF2000CLIPCheckpoint.tensors(g).count == 46, "Complete tiny dual encoder")
for (hidden, vision, layers, patch, projection, tensors, positions) in
  [(512, 768, 12, 32, 512, 398, 50), (512, 768, 12, 16, 512, 398, 197),
   (768, 1024, 24, 14, 768, 590, 257)] {
  let exact = try original(hidden, vision, layers, patch, projection)
  let (h, bytes) = header(exact)
  try HF2000CLIPCheckpoint.validateHeader(h, dataBytes: bytes, geometry: exact)
  try check(HF2000CLIPCheckpoint.tensors(exact).count == tensors, "Original full tensor graph")
  try check(exact.visionPositions == positions, "Original patch positions")
}
for bad: Any in [0, true, 1.5, "8", Double.infinity] {
  var value = config(), text = value["text_config"] as! [String: Any]
  text["num_attention_heads"] = bad; value["text_config"] = text
  try rejects("head geometry") { _ = try HF2000CLIPCheckpoint.Geometry(value) }
}
for key in ["hidden_size", "intermediate_size", "num_hidden_layers", "vocab_size", "max_position_embeddings"] {
  var value = config(), text = value["text_config"] as! [String: Any]
  text.removeValue(forKey: key); value["text_config"] = text
  try rejects("missing geometry") { _ = try HF2000CLIPCheckpoint.Geometry(value) }
}
for bad: Any in [0, true, Double.nan, 1e300, 1e-300] {
  var value = config(), text = value["text_config"] as! [String: Any]
  text["layer_norm_eps"] = bad; value["text_config"] = text
  try rejects("normalization epsilon") { _ = try HF2000CLIPCheckpoint.Geometry(value) }
}
for bad: Any in ["relu", true, 7] {
  var value = config(), text = value["text_config"] as! [String: Any]
  text["hidden_act"] = bad; value["text_config"] = text
  try rejects("unsupported or malformed activation") { _ = try HF2000CLIPCheckpoint.Geometry(value) }
}
for name in ["text_projection.weight", "visual_projection.weight", "logit_scale",
  "vision_model.encoder.layers.0.self_attn.q_proj.weight"] {
  var h = good; h.removeValue(forKey: name)
  try rejects("missing trained tensor") { try HF2000CLIPCheckpoint.validateHeader(h, dataBytes: count, geometry: g) }
}
var extra = good
extra["vision_model.embeddings.patch_embedding.bias"] = ["shape": [4], "dtype": "F32", "data_offsets": [0, 16]]
try rejects("fabricated patch bias") { try HF2000CLIPCheckpoint.validateHeader(extra, dataBytes: count, geometry: g) }
for replacement: [String: Any] in [
  ["shape": [1], "dtype": "F32", "data_offsets": [0, 4]],
  ["shape": [], "dtype": "I64", "data_offsets": [0, 8]],
  ["shape": [], "dtype": "F32", "data_offsets": [true, 4]],
  ["shape": [], "dtype": "F32", "data_offsets": [0.5, 4.5]],
  ["shape": [], "dtype": "F32", "data_offsets": [count, count + 4]],
] {
  var h = good; h["logit_scale"] = replacement
  try rejects("malformed scale tensor") { try HF2000CLIPCheckpoint.validateHeader(h, dataBytes: count, geometry: g) }
}
var overlap = good
overlap["logit_scale"] = ["shape": [], "dtype": "F32", "data_offsets": [4, 8]]
try rejects("overlap and gap") { try HF2000CLIPCheckpoint.validateHeader(overlap, dataBytes: count, geometry: g) }
try rejects("trailing bytes") { try HF2000CLIPCheckpoint.validateHeader(good, dataBytes: count + 1, geometry: g) }
let (bothBuffers, bufferBytes) = header(g, buffers: true)
try HF2000CLIPCheckpoint.validateHeader(bothBuffers, dataBytes: bufferBytes, geometry: g)
try check(bothBuffers.count == 48, "Both original position buffers admitted")
let (channelsLast, channelsLastBytes) = header(g, channelsLast: true)
try HF2000CLIPCheckpoint.validateHeader(channelsLast, dataBytes: channelsLastBytes, geometry: g)
try check(channelsLast.count == good.count, "Explicit channels-last kernel layout")
for dtype in ["F32", "F16", "BF16"] { try inspect(g, scaleType: dtype); passed += 1 }
try rejects("nonabsolute position buffer") { try inspect(g, badPosition: true) }
for scale in [Float.nan, Float.infinity, Float(1000), Float(-1000)] {
  try rejects("nonfinite or nonpositive trained scale") { try inspect(g, scale: scale) }
}
let legacy = try HF2000CLIPCheckpoint.textPooling(["bos_token_id": 0, "eos_token_id": 2, "pad_token_id": 1],
  vocabulary: 49408, start: 49406, end: 49407, padding: 49407)
try check(legacy == .firstMaximumToken, "Legacy metadata preserves original argmax")
try check(try legacy.position(in: [49406, 42, 49407, 49407]) == 2, "First maximum, not final EOS")
let modern = try HF2000CLIPCheckpoint.textPooling(["bos_token_id": 0, "eos_token_id": 1],
  vocabulary: 4, start: 0, end: 1, padding: 1)
try check(try modern.position(in: [0, 3, 1, 2, 1]) == 2, "Modern first EOS, not max or final EOS")
try rejects("missing modern EOS") { _ = try modern.position(in: [0, 2, 3]) }
try rejects("empty pooling") { _ = try legacy.position(in: []) }
try rejects("nonstandard legacy vocabulary") {
  _ = try HF2000CLIPCheckpoint.textPooling(["bos_token_id": 0, "eos_token_id": 2, "pad_token_id": 1],
    vocabulary: 4, start: 0, end: 2, padding: 2)
}
for bad: Any in [true, 2.5, "2", Double.nan] {
  try rejects("malformed EOS metadata") {
    _ = try HF2000CLIPCheckpoint.textPooling(["eos_token_id": bad], vocabulary: 49408,
      start: 49406, end: 49407, padding: 49407)
  }
}

let tokenizerDirectory = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("tokenizer")
try FileManager.default.createDirectory(at: tokenizerDirectory, withIntermediateDirectories: true)
var vocabulary = Dictionary(uniqueKeysWithValues: (0..<49408).map { ("fixture-" + String($0), $0) })
for (token, id) in [("<|startoftext|>", 49406), ("<|endoftext|>", 49407), ("a</w>", 1), ("b</w>", 2)] {
  vocabulary.removeValue(forKey: "fixture-" + String(id)); vocabulary[token] = id
}
try JSONSerialization.data(withJSONObject: vocabulary).write(to: tokenizerDirectory.appendingPathComponent("vocab.json"))
try Data("#version: 0.2\\n".utf8).write(to: tokenizerDirectory.appendingPathComponent("merges.txt"))
let actualTokenizer = try CLIPTokenizer(directory: tokenizerDirectory)
try actualTokenizer.validateVocabulary(size: 49408)
let sequence = try actualTokenizer.encodeUnbounded("a <|endoftext|> b")
try check(sequence == [49406, 1, 49407, 2, 49407], "Existing tokenizer preserves literal EOS")
try check(try legacy.position(in: sequence) == 2, "Pooling follows actual encoded first EOS")
try check(try HF2000CLIPCheckpoint.TextPooling.firstEndToken(49407).position(in: sequence) == 2,
  "Modern pooling follows actual tokenizer too")
print("Passed \\(passed) CPU/data-only CLIP guards; no MLX arrays or model execution.")
`;
    const source = join(directory, "main.swift");
    const executable = join(directory, "clip-contract-tests");
    writeFileSync(source, program);
    const compile = spawnSync("swiftc", ["-module-cache-path", join(directory, "module-cache"), source, "-o", executable], {
      encoding: "utf8", timeout: 90_000, maxBuffer: 2 * 1024 * 1024,
    });
    assert.equal(compile.status, 0, compile.stderr || compile.error?.message);
    const run = spawnSync(executable, [directory], { encoding: "utf8", timeout: 20_000 });
    assert.equal(run.status, 0, run.stderr || run.error?.message);
    assert.match(run.stdout, /Passed 60 CPU\/data-only CLIP guards/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
