// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1965: the regression suites grade from fixtures alone — no model is loaded. The real-weight
/// gate at the bottom is opt-in behind `ORVLET_ENGINE_TEST_MODEL_HOME`.
struct EngineQuantRegressionSuiteRow1965Tests {
  init() { MetalLibraryAnchor.register }

  @Test func reasoningItemsGradeTheChoiceLetterAndRefuseNonsense() throws {
    let item = EngineQuantRegressionSuite.ReasoningItem(id: "x", question: "Q?",
      choices: ["one", "two", "three", "four"], answerIndex: 2)
    for accepted in ["C", "c", "(C)", "C.", "Answer: C", "answer is C", "  C  "] {
      #expect(item.isPassed(by: accepted), "must accept \(accepted)")
    }
    // Ambiguity resolves to the last letter: an answer ending in D grades as D, which is wrong here.
    #expect(!item.isPassed(by: "The answer is C but also D"))
    for refused in ["", "D", "A B C D", "see", "three", "band"] {
      #expect(!item.isPassed(by: refused), "must refuse \(refused)")
    }
    #expect(!EngineQuantRegressionSuite.ReasoningItem(id: "y", question: "Q?", choices: ["a", "b"], answerIndex: 9)
      .isPassed(by: "A"), "an item with an impossible answer index never passes")
  }

  @Test func theBuiltInSuitesAreWellFormed() throws {
    for item in EngineQuantRegressionSuite.reasoningItems {
      #expect(item.choices.count == 4, "\(item.id) has \(item.choices.count) choices")
      #expect((0..<4).contains(item.answerIndex), "\(item.id) answer index out of range")
      #expect(!item.question.isEmpty && item.choices.allSatisfy { !$0.isEmpty }, "\(item.id) has empty text")
    }
    for item in EngineQuantRegressionSuite.instructionItems {
      #expect(!item.constraints.isEmpty, "\(item.id) constrains nothing")
      #expect(!item.prompt.isEmpty)
    }
    for item in EngineQuantRegressionSuite.terminalItems {
      #expect(item.tools.contains { $0.name == item.expectedTool }, "\(item.id) expects an unoffered tool")
      #expect(!item.expectedArguments.isEmpty, "\(item.id) expects no arguments")
      #expect(try JSONSerialization.jsonObject(with: Data(item.tools[0].parametersJSON.utf8)) is [String: Any])
    }
  }

  @Test func instructionConstraintsGradeDeterministically() throws {
    let items = EngineQuantRegressionSuite.instructionItems
    let delta = try #require(items.first { $0.id == "i1" })
    #expect(delta.isPassed(by: "A wide river delta, a second delta nearby."))
    #expect(!delta.isPassed(by: "A wide river delta nearby."))

    let lighthouse = try #require(items.first { $0.id == "i2" })
    #expect(lighthouse.isPassed(by: "A beam sweeps the harbor every night. Ships turn toward home. The lamp never sleeps."))
    #expect(!lighthouse.isPassed(by: "A tall beam sweeps the harbor. Ships turn home. The lamp sleeps."))
    let json = try #require(items.first { $0.id == "i3" })
    #expect(json.isPassed(by: #"{"copper": "Cu", "iron": "Fe", "gold": "Au"}"#))
    #expect(!json.isPassed(by: #"{"copper": "Cu", "iron": "Fe"}"#))

    let storm = try #require(items.first { $0.id == "i4" })
    #expect(storm.isPassed(by: "Dark clouds gather over the bay."))
    #expect(!storm.isPassed(by: "Dark clouds gather quickly over the open bay at dusk."))

    let tea = try #require(items.first { $0.id == "i5" })
    #expect(tea.isPassed(by: "Steep the leaves for three minutes. Serve without sugar."))
    #expect(!tea.isPassed(by: "The leaves steep for three minutes. Serve warm."))

    let clouds = try #require(items.first { $0.id == "i6" })
    #expect(clouds.isPassed(by: "Soft grey clouds will slowly drift"))
    #expect(!clouds.isPassed(by: "Soft grey clouds move far inland."))
    #expect(!clouds.isPassed(by: "Clouds drift"))
  }

  @Test func anItemWithNoConstraintsNeverPasses() throws {
    let empty = EngineQuantRegressionSuite.InstructionItem(id: "e", prompt: "p", constraints: [])
    #expect(!empty.isPassed(by: "anything"))
  }

  @Test func terminalItemsGradeTheEngineParsedCall() throws {
    let items = EngineQuantRegressionSuite.terminalItems
    func call(_ name: String, _ arguments: String) -> LocalToolCall {
      LocalToolCall(id: "call_1", name: name, arguments: arguments)
    }
    let read = try #require(items.first { $0.id == "t1" })
    #expect(read.isPassed(call: call("read_file", #"{"path": "notes.txt"}"#)))
    #expect(!read.isPassed(call: call("read_file", #"{"path": "other.txt"}"#)))
    #expect(!read.isPassed(call: call("list_directory", #"{"path": "notes.txt"}"#)))
    #expect(!read.isPassed(call: call("read_file", #"{"path": 7}"#)))
    #expect(!read.isPassed(call: nil))

    let command = try #require(items.first { $0.id == "t4" })
    #expect(command.isPassed(call: call("run_command", #"{"command": "git status", "cwd": "/workspace"}"#)))
    #expect(!command.isPassed(call: call("run_command", #"{"command": "git status"}"#)))
  }

  @Test func reasoningJSONLLoaderReadsAnArcShapedExport() throws {
    let jsonl = """
    {"id": "x1", "question": "Which is water?", "choices": [{"label": "A", "text": "H2O"}, {"label": "B", "text": "NaCl"}], "answerKey": "A"}
    {"id": "x2", "question": "Which is salt?", "choices": [{"label": "A", "text": "H2O"}, {"label": "B", "text": "NaCl"}], "answerKey": "B"}
    """
    let items = try EngineQuantRegressionSuite.reasoningItems(jsonl: jsonl)
    #expect(items.count == 2)
    #expect(items[0].isPassed(by: "A") && !items[0].isPassed(by: "B"))
    #expect(items[1].isPassed(by: "B") && !items[1].isPassed(by: "A"))
    #expect(throws: CoreFailure.self) { try EngineQuantRegressionSuite.reasoningItems(jsonl: "") }
    #expect(throws: CoreFailure.self) { try EngineQuantRegressionSuite.reasoningItems(jsonl: #"{"question": "q"}"#) }
    #expect(throws: CoreFailure.self) { try EngineQuantRegressionSuite.reasoningItems(jsonl: #"{"question": "q", "choices": [], "answerKey": "A"}"#) }
  }

  // MARK: Real weights (opt-in)

  @Test(.serialized) func temporaryProbePrintsRawAnswers() async throws {
    guard ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] != nil,
      ProcessInfo.processInfo.environment["K5A_PROBE"] == "1" else { return }
    let host = try await probeHost()
    defer { Task { await host.shutdown() } }
    let baseline = try #require(await host.models().first { $0.id.contains("Qwen3-0.6B-bf16") && $0.kind == "chat" })
    _ = try await host.load(baseline.id)
    for item in EngineQuantRegressionSuite.reasoningItems.prefix(3) {
      let answer = try await host.complete(model: baseline.id, request: .init(
        messages: [.init(role: .user, content: item.prompt)], tools: [], toolChoice: .none,
        parallelTools: true, maxTokens: 128, temperature: 0))
      print("PROBE-R-\(item.id)-START[\(answer.text)]END passed=\(item.isPassed(by: answer.text)) out=\(answer.outputTokens)")
    }
    let ifItem = try #require(EngineQuantRegressionSuite.instructionItems.first { $0.id == "i1" })
    let ifAnswer = try await host.complete(model: baseline.id, request: .init(
      messages: [.init(role: .user, content: ifItem.prompt)], tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: 128, temperature: 0))
    print("PROBE-I-i1-START[\(ifAnswer.text)]END passed=\(ifItem.isPassed(by: ifAnswer.text))")
    await host.shutdown()
  }

  private func probeHost() async throws -> EngineModelHost {
    var options = EngineOptions()
    options.home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
    options.modelsDirectory = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".orvlet/models").path
    options.idleUnloadSeconds = 0
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  @Test(.serialized) func theRealPairRunsEverySuiteAndReportsWilsonIntervals() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.modelsDirectory = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".orvlet/models").path
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    defer { Task { await host.shutdown() } }
    let catalog = await host.models(refresh: true)
    guard catalog.contains(where: { $0.id.contains("Qwen3-0.6B-bf16") && $0.kind == "chat" }),
      catalog.contains(where: { $0.id.contains("Qwen3-0.6B-4bit") && $0.kind == "chat" }) else {
      print("skipped: the Qwen3-0.6B bf16/4-bit pair is not both under the model home")
      return
    }
    let receipt = try await host.quantRegressionSuite(
      baselineID: try #require(catalog.first { $0.id.contains("Qwen3-0.6B-bf16") && $0.kind == "chat" }).id,
      quantizedID: try #require(catalog.first { $0.id.contains("Qwen3-0.6B-4bit") && $0.kind == "chat" }).id,
      reasoningItems: EngineQuantRegressionSuite.reasoningItems, maxTokens: 64)
    #expect(receipt.object == "orvlet.quant-regression-suite")
    #expect(receipt.suites.count == 3 && receipt.overall.suite == "overall")
    for outcome in receipt.suites + [receipt.overall] {
      #expect(outcome.baseline.total > 0 && outcome.quantized.total > 0)
      #expect(outcome.baseline.interval95.lower >= 0 && outcome.baseline.interval95.upper <= 1)
      #expect(outcome.quantized.interval95.lower >= 0 && outcome.quantized.interval95.upper <= 1)
      #expect(outcome.comparison.intervalsOverlap ==
        outcome.baseline.interval95.overlaps(outcome.quantized.interval95))
    }
    #expect(receipt.baseline.modelId.contains("Qwen3-0.6B-bf16"))
    #expect(receipt.quantized.modelId.contains("Qwen3-0.6B-4bit"))
    print("ROW1965-RECEIPT " + String(decoding: try JSONEncoder().encode(receipt), as: UTF8.self))
  }
}
