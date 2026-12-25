// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Power modes, the bandwidth estimate, GPU capture arming and sampling-control parsing
/// (specs/orvlet-engine-power-and-diagnostics.md, specs/orvlet-engine-sampling-controls.md).
@Suite(.serialized) struct EnginePowerTests {
  init() { MetalLibraryAnchor.register }

  private func conditions(thermal: UInt32 = 0, lowPower: Bool = false, source: EnginePowerSource = .ac) -> EnginePowerConditions {
    EnginePowerConditions(thermalState: thermal, lowPowerMode: lowPower, powerSource: source)
  }

  @Test func thePolicyTableResolvesEachMode() {
    let resolve = EnginePowerPolicy.resolve
    #expect(resolve(.performance, conditions(thermal: 3, lowPower: true, source: .battery)).dutyCycle == 1)
    #expect(resolve(.performance, conditions(thermal: 3, lowPower: true, source: .battery)).backgroundPaused == false)
    let idle = resolve(.balanced, conditions())
    #expect(idle.dutyCycle == 1 && !idle.backgroundPaused && idle.reasons.isEmpty)
    #expect(resolve(.balanced, conditions(thermal: 1)).dutyCycle == 1)
    let battery = resolve(.balanced, conditions(source: .battery))
    #expect(battery.dutyCycle == 1 && battery.backgroundPaused && battery.reasons == ["battery"])
    let lowPower = resolve(.balanced, conditions(lowPower: true))
    #expect(lowPower.dutyCycle == 0.75 && lowPower.backgroundPaused && lowPower.reasons == ["low-power-mode"])
    #expect(resolve(.balanced, conditions(thermal: 2)).dutyCycle == 0.75)
    let critical = resolve(.balanced, conditions(thermal: 3, lowPower: true, source: .battery))
    #expect(critical.dutyCycle == 0.5, "the lowest duty cycle wins")
    #expect(critical.reasons == ["battery", "low-power-mode", "thermal-critical"])
    let quiet = resolve(.quiet, conditions())
    #expect(quiet.dutyCycle == 0.5 && quiet.backgroundPaused && quiet.reasons == ["quiet"])
    #expect(abs(resolve(.quiet, conditions(thermal: 2)).dutyCycle - 1.0 / 3.0) < 1e-9)
    #expect(EnginePowerMode(option: nil) == .balanced && EnginePowerMode(option: "turbo") == .balanced)
    #expect(EnginePowerMode(option: "quiet") == .quiet)
  }

  @Test func thePacerWaitsInProportionToWork() {
    var pacer = EngineDutyPacer()
    let start = ContinuousClock.now
    #expect(pacer.wait(now: start, dutyCycle: 0.5) == .zero, "the first step has no measured work")
    #expect(pacer.wait(now: start + .milliseconds(40), dutyCycle: 0.5) == .milliseconds(40))
    #expect(pacer.wait(now: start + .milliseconds(60), dutyCycle: 0.75) == .milliseconds(20) / 3)
    #expect(pacer.wait(now: start + .milliseconds(90), dutyCycle: 1) == .zero)
    #expect(pacer.wait(now: start + .seconds(10), dutyCycle: 0.1) == EngineDutyPacer.maximumWait)
  }

  @Test func timerSlackIsRepaidFromTheNextWait() {
    var pacer = EngineDutyPacer()
    let start = ContinuousClock.now
    _ = pacer.wait(now: start, dutyCycle: 0.5)
    // 4 ms of work asks for 4 ms; the sleep really takes 5 ms.
    #expect(pacer.wait(now: start + .milliseconds(4), dutyCycle: 0.5) == .milliseconds(4))
    pacer.resumed(at: start + .milliseconds(9))
    #expect(pacer.oversleep == .milliseconds(1))
    // The next 4 ms step repays the extra millisecond, so busy time ÷ elapsed stays at one half.
    #expect(pacer.wait(now: start + .milliseconds(13), dutyCycle: 0.5) == .milliseconds(3))
    pacer.resumed(at: start + .milliseconds(16))
    #expect(pacer.oversleep == .zero)
    // A step that never slept (no resumed call) carries no debt.
    #expect(pacer.wait(now: start + .milliseconds(20), dutyCycle: 0.5) == .milliseconds(4))
  }

  @Test func thePacingProcessorSlowsStepsAtAHalfDutyCycle() {
    let processor = EnginePowerPacingProcessor(dutyCycle: { 0.5 })
    let logits = MLXArray([Float(1), 2, 3])
    let started = ContinuousClock.now
    for _ in 0..<4 {
      _ = processor.process(logits: logits)
      usleep(20_000)
    }
    let elapsed = started.duration(to: .now)
    // Four steps of 20 ms work, three measured waits of about 20 ms each.
    #expect(elapsed >= .milliseconds(130), "\(elapsed)")
  }

  @Test func powerChangesAreReportedOnce() async throws {
    let power = EnginePower()
    let seen = LockedBox([EnginePowerStatus]())
    power.start { status in seen.value.append(status) }
    for _ in 0..<50 where seen.value.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
    #expect(seen.value.count == 1, "the first report always goes out")
    print("power now: \(String(describing: seen.value.first))")
    power.setMode("quiet")
    power.setMode("quiet")
    #expect(seen.value.count == 2, "a change is reported once")
    #expect(seen.value.last?.mode == .quiet && seen.value.last?.backgroundPaused == true)
    power.record(EnginePowerConditions(thermalState: 2, lowPowerMode: false, powerSource: .ac))
    #expect(abs(power.dutyCycle - 1.0 / 3.0) < 1e-9)
    power.setMode("performance")
    #expect(power.dutyCycle == 1 && !power.backgroundPaused)
  }

  @Test func theBandwidthEstimateUsesTheChipTable() {
    #expect(EngineBandwidthEstimate.peak(for: "Apple M3 Max") == .init(low: 300, high: 400))
    #expect(EngineBandwidthEstimate.peak(for: "Apple M1") == .init(low: 68.25, high: 68.25))
    #expect(EngineBandwidthEstimate.peak(for: "Apple M9 Hyper") == nil, "an unknown chip has no peak")
    let dense = EngineBandwidthEstimate.make(chip: "Apple M4 Pro", model: (4_000_000_000, false), liveRate: 50, lastRate: 10)
    #expect(dense.effectiveGBps == 200 && dense.live && dense.basis == "dense" && dense.peakGBps?.high == 273)
    let last = EngineBandwidthEstimate.make(chip: nil, model: (1_000_000_000, false), liveRate: nil, lastRate: 12.5)
    #expect(last.effectiveGBps == 12.5 && !last.live && last.peakGBps == nil)
    let moe = EngineBandwidthEstimate.make(chip: "Apple M5", model: (9_000_000_000, true), liveRate: 40, lastRate: nil)
    #expect(moe.effectiveGBps == nil && moe.basis == "mixture-of-experts")
    #expect(EngineBandwidthEstimate.make(chip: nil, model: nil, liveRate: nil, lastRate: nil).basis == "no-model")
    print("this Mac: \(EngineBandwidthEstimate.chipName ?? "unknown")")
    #expect(EngineBandwidthEstimate.chipName?.hasPrefix("Apple") == true)
  }

  @Test func theMonitorReportsPowerAndBandwidth() async throws {
    let monitor = EngineMonitor(log: EngineLog(directory: nil))
    let snapshot = await monitor.snapshot()
    #expect(snapshot.power != nil)
    #expect(snapshot.bandwidth?.basis == "no-model")
    guard case .json(let object) = await monitor.reply(route: "/orvlet/metrics") else { Issue.record("not JSON"); return }
    #expect((object["power"] as? [String: Any])?["mode"] as? String != nil)
    #expect((object["bandwidth"] as? [String: Any])?["basis"] as? String == "no-model")
    let encoded = try JSONEncoder().encode(snapshot)
    let decoded = try #require(try JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    #expect((decoded["power"] as? [String: Any])?["conditions"] != nil)
  }

  @Test func gpuCaptureNeedsTheLaunchSwitchAndAFolder() throws {
    let capture = EngineGPUCapture()
    if EngineGPUCapture.enabled {
      #expect(throws: CoreFailure.self) { try capture.arm(directory: "/definitely/not/a/folder") }
      try capture.arm(directory: NSTemporaryDirectory())
      #expect(capture.isArmed)
    } else {
      #expect(throws: CoreFailure.self) { try capture.arm(directory: NSTemporaryDirectory()) }
      #expect(!capture.isArmed)
    }
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("gputrace-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let date = Date(timeIntervalSince1970: 1_800_000_000)
    let first = EngineGPUCapture.traceURL(in: folder, now: date)
    try Data().write(to: first)
    let second = EngineGPUCapture.traceURL(in: folder, now: date)
    #expect(first != second && second.lastPathComponent.hasSuffix("-2.gputrace"), "an existing trace is never overwritten")
  }

  @Test func controlRequestsAnswerPowerAndRefuseCaptureWithoutAFolder() throws {
    let power = try #require(try EngineControlExtras.handle(try EngineControl.parseRequest(Data(#"{"type":"request","id":"1","method":"power"}"#.utf8))))
    #expect(power is EnginePowerStatus)
    #expect(throws: CoreFailure.self) {
      _ = try EngineControlExtras.handle(try EngineControl.parseRequest(Data(#"{"type":"request","id":"2","method":"gpuCapture","params":{}}"#.utf8)))
    }
    #expect(try EngineControlExtras.handle(try EngineControl.parseRequest(Data(#"{"type":"request","id":"3","method":"nope"}"#.utf8))) == nil)
    #expect(EngineControlExtras.capabilities.contains("power-modes"))
  }

  // MARK: Sampling controls

  @Test func samplingControlsParseWithinTheirLimits() throws {
    let parsed = try LocalSamplingControls.parse(["logit_bias": ["12": -100, "7": 2.5], "banned_strings": ["foo", "bar baz"]], route: .chat)
    #expect(parsed.logitBias == [12: -100, 7: 2.5])
    #expect(parsed.bannedStrings == ["foo", "bar baz"])
    #expect(parsed.ggufBias == [[7, 2.5], [12, -100]])
    #expect(try LocalSamplingControls.parse(["token_healing": true], route: .completions).tokenHealing)
    #expect(try LocalSamplingControls.parse(["logit_bias": [:]], route: .chat).isEmpty)
    for bad: [String: Any] in [
      ["logit_bias": ["x": 1]], ["logit_bias": ["-1": 1]], ["logit_bias": ["1": 101]], ["logit_bias": ["1": true]],
      ["logit_bias": [1, 2]], ["banned_strings": [""]], ["banned_strings": [String(repeating: "a", count: 257)]],
      ["banned_strings": Array(repeating: "a", count: 33)], ["token_healing": true], ["token_healing": "yes"],
    ] {
      #expect(throws: LocalAPIInputError.self, "\(bad)") { _ = try LocalSamplingControls.parse(bad, route: .chat) }
    }
    var many: [String: Any] = [:]
    for id in 0...1024 { many[String(id)] = 1 }
    #expect(throws: LocalAPIInputError.self) { _ = try LocalSamplingControls.parse(["logit_bias": many], route: .chat) }
    #expect(throws: LocalAPIInputError.self) { _ = try LocalSamplingControls.parse(["logit_bias": ["1": 1]], route: .messages) }
  }

  @Test func chatRequestsRefuseControlsWithToolsLogprobsOrStructuredOutput() throws {
    func request(_ extra: [String: Any]) throws -> LocalAPIRequest {
      var body: [String: Any] = ["messages": [["role": "user", "content": "Hi"]], "logit_bias": ["1": 1]]
      for (key, value) in extra { body[key] = value }
      return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false)
    }
    #expect(try request([:]).inference.controls.logitBias == [1: 1])
    #expect(try request([:]).inference.needsDirectGeneration)
    #expect(throws: LocalAPIInputError.self) { _ = try request(["logprobs": true]) }
    #expect(throws: LocalAPIInputError.self) { _ = try request(["response_format": ["type": "json_object"]]) }
    #expect(throws: LocalAPIInputError.self) { _ = try request(["chat_template_kwargs": ["enable_thinking": true]]) }
    #expect(throws: LocalAPIInputError.self) {
      _ = try request(["tools": [["type": "function", "function": ["name": "f", "parameters": ["type": "object"]]]]])
    }
    #expect(throws: LocalAPIInputError.self) { _ = try request(["token_healing": true]) }
    let plain = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: ["messages": [["role": "user", "content": "Hi"]]]),
      anthropic: false)
    #expect(NativeSpeculativeGeneration.accepts(plain.inference) == false || plain.inference.controls.isEmpty)
    let completions = try CompletionsAPI.translate(["prompt": "x", "logit_bias": ["3": 1], "banned_strings": ["y"], "token_healing": true])
    #expect(completions.prompt == "x", "the completions route accepts the three fields")
  }

  @Test func theBannedStringScannerFindsMatchesAndWithholdsTails() {
    let scanner = BannedStringScanner(["world", "xyz"])
    let text = Array("Hello wor".utf8)
    #expect(scanner.firstMatch(in: text, previous: 5) == nil)
    let ends = [5, 9]  // "Hello", " wor"
    #expect(scanner.publishable(text, ends: ends) == 5, "' wor' could become 'world': withheld from its token's start")
    let full = Array("Hello world".utf8)
    #expect(scanner.firstMatch(in: full, previous: 9) == 6)
    #expect(BannedStringScanner.token(holding: 6, ends: [5, 9, 11]) == 1)
    #expect(scanner.firstMatch(in: full, previous: 11) == nil, "only a match ending in the newest token is new")
    #expect(scanner.publishable(Array("Hello there".utf8), ends: [5, 11]) == 11)
    #expect(UTF8Bytes.boundary(Array("aé".utf8), upTo: 2) == 1, "a cut inside é backs off to its start")
    #expect(UTF8Bytes.boundary(Array("aé".utf8), upTo: 3) == 3)
  }

  @Test func retainedGGUFPrefixesStayWithheldAndParticipateInRollback() {
    let scanner = BannedStringScanner(["bad", "axy"])
    // First segment: a | b | ad. "bad" rolls back to retained a with its original token end.
    let first = Array("abad".utf8)
    let firstMatch = scanner.firstMatch(in: first, previous: 2)
    #expect(firstMatch == 1)
    #expect(BannedStringScanner.token(holding: firstMatch!, ends: [1, 2, 4]) == 1)
    var controls = LocalSamplingControls()
    controls.bannedStrings = ["bad", "axy"]
    #expect(controls.defersPublication, "no segment may publish bytes that a later rollback can remove")
    #expect(scanner.publishable(Array("ab".utf8), ends: [1, 2]) == 1,
      "suffix-only withholding would prematurely publish a before the first rollback")
    // Retry x | y: scanning the combined answer finds a match beginning in the retained token.
    let combined = Array("axy".utf8)
    let match = scanner.firstMatch(in: combined, previous: 2)
    #expect(match == 0)
    #expect(BannedStringScanner.token(holding: match!, ends: [1, 2, 3]) == 0)
    controls.bannedStrings = []
    controls.logitBias = [1: 5]
    #expect(!controls.defersPublication, "bias and healing alone retain incremental streaming")
  }

  @Test func controlledGGUFSegmentsKeepTheirAdmissionSettings() throws {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "hello")], tools: [],
      toolChoice: .none, parallelTools: true, maxTokens: 8, temperature: 0)
    request.stop = ["STOP"]
    request.cachePartition = EngineCallerScope.$current.withValue("key:first") { .forCaller(key: nil, salt: nil) }
    let sampling = try EngineControlledGeneration.ggufSegmentSampling(request, prefillChunk: 128, contextShift: false)
    #expect(sampling["partition"] as? String == request.cachePartition.id)
    #expect(sampling["prefill_chunk"] as? Int == 128)
    #expect(sampling["stop"] as? [String] == ["STOP"])
    #expect(sampling["keep_cache"] == nil)
    request.cachePartition = EngineCallerScope.$current.withValue("key:second") { .forCaller(key: nil, salt: nil) }
    let other = try EngineControlledGeneration.ggufSegmentSampling(request, prefillChunk: 128, contextShift: false)
    #expect(other["partition"] as? String != sampling["partition"] as? String)
    request.nKeep = 12
    #expect(throws: CoreFailure.self) {
      _ = try EngineControlledGeneration.ggufSegmentSampling(request, prefillChunk: 128, contextShift: true)
    }
  }

  @Test func theRulesProcessorBiasesBansAndHeals() {
    let processor = EngineLogitRulesProcessor(bias: [0: 5, 2: -100], firstBan: [1], firstAllowed: [1, 3])
    let logits = MLXArray([Float(0), 0, 0, 0]).reshaped([1, 4])
    let first = processor.process(logits: logits).asArray(Float.self)
    #expect(first[0] == -Float.infinity, "not allowed by healing")
    #expect(first[1] == -Float.infinity, "banned at the first step")
    #expect(first[2] == -Float.infinity, "a -100 bias bans")
    #expect(first[3] == 0)
    let second = processor.process(logits: logits).asArray(Float.self)
    #expect(second == [5, 0, -Float.infinity, 0], "the first-step rules end after the first step")
    let wrong = EngineLogitRulesProcessor(bias: [9: 1])
    _ = wrong.process(logits: logits)
    #expect(wrong.problem?.contains("outside this model's vocabulary") == true)
  }
}
