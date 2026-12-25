// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

private struct CoreMLReportEmbeddingResponderRow1122: LocalEmbeddingResponding {
  let report: CoreMLComputePlanReportRow1122
  func configuredEmbeddingModel() async -> String? { "fixture/coreml-encoder" }
  func embeddingModelIdentifiers() async -> [String] { ["fixture/coreml-encoder"] }
  func embed(model: String, inputs: [String]) async throws -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor) {
    let vectors = inputs.map { $0 == "query" || $0 == "near" ? [1.0, 0.0] : [0.0, 1.0] }
    return (.init(model: model, vectors: vectors, promptTokens: inputs.count * 4, computePlan: report),
      .init(id: model, label: model, dimensions: 2))
  }
  // Ollama requests use its truncate policy; the fixture's vectors do not depend on it.
  func embed(model: String, inputs: [String], options: NativeEmbeddingRequestOptions) async throws
    -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor) {
    try await embed(model: model, inputs: inputs)
  }
}

@Suite struct CoreMLEmbeddingEncoderRow1122Tests {
  @Test func admitsACompiledPackageThroughTheExistingSentenceModelSelection() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-coreml-embedding-row1122-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try FileManager.default.createDirectory(at: folder.appendingPathComponent("1_Pooling", isDirectory: true), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: folder.appendingPathComponent("model.mlmodelc/weights", isDirectory: true), withIntermediateDirectories: true)
    func write(_ path: String, _ value: String) throws {
      try Data(value.utf8).write(to: folder.appendingPathComponent(path))
    }
    try write("config.json", #"{"model_type":"bert","architectures":["BertModel"],"hidden_size":4,"num_attention_heads":2,"num_hidden_layers":1,"intermediate_size":8,"max_position_embeddings":8,"vocab_size":16,"type_vocab_size":2,"pad_token_id":0,"hidden_act":"gelu","position_embedding_type":"absolute"}"#)
    try write("sentence_bert_config.json", #"{"max_seq_length":4}"#)
    try write("modules.json", #"[{"type":"sentence_transformers.models.Transformer","path":""},{"type":"sentence_transformers.models.Pooling","path":"1_Pooling"}]"#)
    try write("1_Pooling/config.json", #"{"word_embedding_dimension":4,"pooling_mode_mean_tokens":true}"#)
    try write("tokenizer.json", #"{}"#)
    try write("tokenizer_config.json", #"{}"#)
    try write("model.mlmodelc/weights/weight.bin", "compiled Core ML fixture marker")

    // Discovery and selection share the existing installed model folder. These fake bytes
    // prove only metadata admission; the production loader still validates real Core ML data.
    #expect(HubModelFiles.complete(folder))
    let readiness = await NativeModelReadiness.inspect(folder)
    #expect(readiness.embeddingCandidate)
    let selection = try await NativeEmbeddingSelection.inspect(folder)
    #expect(selection.choice.backend == .coreML)
    #expect(selection.choice.identity.provider == "coreml-sentence-embedding-v1")
    try selection.validate()
  }

  @Test func padsFixedWidthInputsAndMasksPadding() throws {
    let input = try CoreMLEmbeddingInputRow1122.make(tokens: [101, 7, 102], maximumTokens: 6, padToken: 0)
    #expect(input.ids == [101, 7, 102, 0, 0, 0])
    #expect(input.attentionMask == [1, 1, 1, 0, 0, 0])
    #expect(input.tokenTypes == [0, 0, 0, 0, 0, 0])
    #expect(input.tokenCount == 3)
  }

  @Test func refusesInvalidCoreMLInputGeometryAndTokenIDs() {
    #expect(throws: CoreFailure.self) {
      _ = try CoreMLEmbeddingInputRow1122.make(tokens: [1], maximumTokens: 512, padToken: -1)
    }
    #expect(throws: CoreFailure.self) {
      _ = try CoreMLEmbeddingInputRow1122.make(tokens: [Int(Int32.max) + 1], maximumTokens: 8, padToken: 0)
    }
    #expect(throws: CoreFailure.self) {
      _ = try CoreMLEmbeddingInputRow1122.make(tokens: [1, 2, 3, 4, 5], maximumTokens: 4, padToken: 0)
    }
  }

  @Test func acceptsTheInt32MaximumAndRejectsValuesAboveIt() throws {
    let maximumID = Int(Int32.max)
    let input = try CoreMLEmbeddingInputRow1122.make(tokens: [maximumID], maximumTokens: 4, padToken: maximumID)
    #expect(input.ids == [Int32.max, Int32.max, Int32.max, Int32.max])

    #expect(throws: CoreFailure.self) {
      _ = try CoreMLEmbeddingInputRow1122.make(tokens: [1], maximumTokens: 4, padToken: maximumID + 1)
    }
  }

  @Test func reportsPlanPlacementAsAnticipatedAndKeepsUnknownOperationsVisible() {
    let report = CoreMLComputePlanReportRow1122.summarize(modelStructure: "program", usages: [
      .init(preferred: "neuralEngine", supported: ["cpu", "neuralEngine"]),
      .init(preferred: "cpu", supported: ["cpu"]),
      .init(preferred: nil, supported: []),
    ])
    #expect(report.allowedComputeUnits == "cpuAndNeuralEngine")
    #expect(report.modelStructure == "program")
    #expect(report.inspectedOperations == 3)
    #expect(report.neuralEnginePreferredOperations == 1)
    #expect(report.preferredDeviceCounts["cpu"] == 1)
    #expect(report.supportedDeviceCounts["neuralEngine"] == 1)
    #expect(report.unknownUsageCount == 1)
  }

  @Test func missingNeuralEnginePreferenceIsNotPresentedAsANEPlacement() {
    let report = CoreMLComputePlanReportRow1122.summarize(modelStructure: "neuralNetwork", usages: [
      .init(preferred: "cpu", supported: ["cpu"]),
    ])
    #expect(report.neuralEnginePreferredOperations == 0)
    #expect(report.preferredDeviceCounts["gpu"] == 0)
    #expect(report.unknownUsageCount == 0)
  }

  @Test func rerankProductionRouteReturnsTheSelectedModelsPlanSummary() async throws {
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-coreml-rerank-row1122-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: home) }
    var options = EngineOptions()
    options.home = home.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let token = String(repeating: "5", count: 64)
    let report = CoreMLComputePlanReportRow1122.summarize(modelStructure: "program", usages: [
      .init(preferred: "neuralEngine", supported: ["cpu", "neuralEngine"]),
    ])
    let embeddings = CoreMLReportEmbeddingResponderRow1122(report: report)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token, embeddingResponder: embeddings)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let body = try JSONSerialization.data(withJSONObject: ["query": "query", "documents": ["far", "near"]])
    let reply = try await http(port, "POST", path: "/v1/rerank",
      token: token, body: body, contentType: "application/json")
    #expect(reply.status == 200)
    let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
    let orvlet = try #require(json["orvlet"] as? [String: Any])
    let execution = try #require(orvlet["embedding_execution"] as? [String: Any])
    #expect(execution["allowed_compute_units"] as? String == "cpuAndNeuralEngine")
    #expect(execution["placement"] as? String == "anticipated")
    #expect(execution["actual_placement_confirmed"] as? Bool == false)
    #expect(execution["neural_engine_preferred_operations"] as? Int == 1)

    let embeddingBody = try JSONSerialization.data(withJSONObject: [
      "model": "fixture/coreml-encoder", "input": "hello",
    ])
    let embedding = try await http(port, "POST", path: "/v1/embeddings",
      token: token, body: embeddingBody, contentType: "application/json")
    #expect(embedding.status == 200)
    let embeddingJSON = try #require(try JSONSerialization.jsonObject(with: embedding.body) as? [String: Any])
    let embeddingOrvlet = try #require(embeddingJSON["orvlet"] as? [String: Any])
    let embeddingExecution = try #require(embeddingOrvlet["embedding_execution"] as? [String: Any])
    #expect(embeddingExecution["allowed_compute_units"] as? String == "cpuAndNeuralEngine")
    #expect(embeddingExecution["actual_placement_confirmed"] as? Bool == false)

    let ollamaBody = try JSONSerialization.data(withJSONObject: ["model": "fixture/coreml-encoder", "input": ["near"]])
    let ollama = try await http(port, "POST", path: "/api/embed", token: token, body: ollamaBody, contentType: "application/json")
    #expect(ollama.status == 200)
    let ollamaJSON = try #require(try JSONSerialization.jsonObject(with: ollama.body) as? [String: Any])
    let ollamaExecution = try #require((ollamaJSON["orvlet"] as? [String: Any])?["embedding_execution"] as? [String: Any])
    #expect(ollamaExecution["allowed_compute_units"] as? String == "cpuAndNeuralEngine")
    #expect(ollamaExecution["actual_placement_confirmed"] as? Bool == false)

    var arrayRequest = URLRequest(url: try #require(URL(string: "http://127.0.0.1:\(port)/embedding")))
    arrayRequest.httpMethod = "POST"
    arrayRequest.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    arrayRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
    arrayRequest.httpBody = try JSONSerialization.data(withJSONObject: ["content": "near"])
    let (arrayBody, arrayResponse) = try await sessionData(for: arrayRequest)
    let arrayHTTP = try #require(arrayResponse as? HTTPURLResponse)
    #expect(arrayHTTP.statusCode == 200)
    #expect(arrayHTTP.value(forHTTPHeaderField: "X-Orvlet-Embedding-Compute-Units") == "cpuAndNeuralEngine")
    #expect(arrayHTTP.value(forHTTPHeaderField: "X-Orvlet-Embedding-Plan-Placement") == "anticipated")
    #expect(arrayHTTP.value(forHTTPHeaderField: "X-Orvlet-Embedding-Actual-Placement-Confirmed") == "false")
    #expect(try JSONSerialization.jsonObject(with: arrayBody) is [[String: Any]])
    await host.shutdown()
  }

  /// Real compiled fixture (receipt row1122): ORVLET_ROW1122_COREML_FIXTURE names the encoder
  /// folder and ORVLET_ROW1122_COREML_REFERENCE its fp32 Sentence Transformers reference vectors.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ROW1122_COREML_FIXTURE"] != nil))
  func loadsARealCompiledEncoderWithANeuralEnginePlanAndReferenceVectors() async throws {
    let environment = ProcessInfo.processInfo.environment
    let folder = URL(fileURLWithPath: try #require(environment["ORVLET_ROW1122_COREML_FIXTURE"]), isDirectory: true)
    let referenceURL = URL(fileURLWithPath: try #require(environment["ORVLET_ROW1122_COREML_REFERENCE"]))
    let reference = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: referenceURL)) as? [String: Any])
    let items = try #require(reference["items"] as? [[String: Any]])
    let selection = try await NativeEmbeddingSelection.inspect(folder)
    #expect(selection.choice.backend == .coreML)
    let model = try await NativeEmbeddingModel.load(selection, core: EngineGovernor(observeSystem: false))
    let plan = try #require(model.computePlanReport)
    #expect(plan.modelStructure == "program")
    #expect(plan.neuralEnginePreferredOperations > 0)
    #expect(plan.preferredDeviceCounts["gpu"] == 0)
    for item in items {
      let text = try #require(item["text"] as? String)
      let expected = try #require(item["vector"] as? [Double])
      let value = try #require(try await model.encode(text))
      #expect(value.promptTokens == item["tokens"] as? Int)
      let cosine = zip(value.vector, expected).reduce(0) { $0 + $1.0 * $1.1 }
      #expect(cosine >= 0.999, "\(text): cosine \(cosine)")
    }
  }

  /// A compiled model whose interface disagrees with the folder's declared geometry is refused.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ROW1122_COREML_FIXTURE"] != nil))
  func refusesARealCompiledEncoderWhoseInterfaceDisagreesWithItsMetadata() async throws {
    let source = URL(fileURLWithPath: try #require(ProcessInfo.processInfo.environment["ORVLET_ROW1122_COREML_FIXTURE"]), isDirectory: true)
    let copy = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-coreml-geometry-row1122-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: copy) }
    try FileManager.default.copyItem(at: source, to: copy)
    let sentence = copy.appendingPathComponent("sentence_bert_config.json")
    try FileManager.default.removeItem(at: sentence)
    try Data(#"{"max_seq_length":128,"do_lower_case":false}"#.utf8).write(to: sentence)
    let selection = try await NativeEmbeddingSelection.inspect(copy)
    await #expect(throws: CoreFailure.self) {
      _ = try await NativeEmbeddingModel.load(selection, core: EngineGovernor(observeSystem: false))
    }
  }

  /// The configured-model host path must carry the loaded encoder's plan into the completion
  /// every route serializes (the mock-responder tests above cannot observe this wiring).
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ROW1122_COREML_FIXTURE"] != nil))
  func hostEmbeddingCompletionCarriesTheRealEncodersComputePlan() async throws {
    MetalLibraryAnchor.register
    let folder = try #require(ProcessInfo.processInfo.environment["ORVLET_ROW1122_COREML_FIXTURE"])
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-coreml-host-row1122-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: home) }
    var options = EngineOptions()
    options.home = home.path
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "row-1122-coreml", path: folder)]
    options.embeddingModel = "library/row-1122-coreml/_root"
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let (completion, descriptor) = try await host.embed(model: "library/row-1122-coreml/_root", inputs: ["The cat sat on the mat."])
    #expect(descriptor.dimensions == 384)
    let plan = try #require(completion.computePlan)
    #expect(plan.allowedComputeUnits == "cpuAndNeuralEngine")
    #expect(plan.neuralEnginePreferredOperations > 0)
    await host.shutdown()
  }
}
