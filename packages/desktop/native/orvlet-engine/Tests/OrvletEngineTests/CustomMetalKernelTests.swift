// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct CustomMetalKernelTests {
  /// Locates MLX's Metal library when this suite runs in its own test process.
  init() { MetalLibraryAnchor.register }

  private func request(
    source: String = "uint elem = thread_position_in_grid.x; out[elem] = input[elem];",
    inputs: String = #"[{"shape":[4],"dtype":"float32","values":[1,2,3,4]}]"#,
    inputNames: String = #"["input"]"#,
    outputNames: String = #"["out"]"#,
    outputShapes: String = #"[[4]]"#,
    outputDTypes: String = #"["float32"]"#,
    grid: String = #"[4,1,1]"#,
    threadGroup: String = #"[4,1,1]"#,
    extra: String = ""
  ) -> Data {
    let extraFields = extra.isEmpty ? "" : ",\(extra)"
    return Data((#"{"name":"copy4","inputNames":\#(inputNames),"outputNames":\#(outputNames),"source":\#(String(reflecting: source)),"inputs":\#(inputs),"grid":\#(grid),"threadGroup":\#(threadGroup),"outputShapes":\#(outputShapes),"outputDTypes":\#(outputDTypes)\#(extraFields)}"#).utf8)
  }

  @Test func parsesInlineSourceTypedTensorsAndTemplateDTypes() throws {
    let data = request(
      source: "uint elem = thread_position_in_grid.x; out[elem] = metal::exp(input[elem]);",
      extra: ##""template":[{"name":"T","value":"float32"}],"header":"#include <metal_stdlib>","ensureRowContiguous":false,"atomicOutputs":false,"initValue":0"##)
    let parsed = try EngineCustomMetalKernel.parse(data)
    #expect(parsed.name == "copy4")
    #expect(parsed.template?.count == 1)
    #expect(parsed.ensureRowContiguous == false)
    #expect(parsed.header == "#include <metal_stdlib>")
  }

  @Test func rejectsMalformedIdentifiersAndMismatchedTensorContracts() {
    for data in [
      request(inputNames: #"["input;system"]"#),
      request(inputNames: #"[]"#),
      request(outputDTypes: #"["float64"]"#),
      request(inputs: #"[{"shape":[2,2],"dtype":"float32","values":[1,2,3]}]"#),
      request(grid: #"[2147483647,2,1]"#),
      request(threadGroup: #"[32,32,2]"#),
      request(extra: #""template":[{"name":"T","value":2147483648}]"#),
    ] {
      #expect(throws: CoreFailure.self) { try EngineCustomMetalKernel.parse(data) }
    }
  }

  @Test func preservesIntegerPrecisionAndRejectsOutOfRangeValues() throws {
    let valid = request(
      inputs: #"[{"shape":[2],"dtype":"int32","values":[16777217,-3]}]"#,
      outputDTypes: #"["int32"]"#)
    let parsed = try EngineCustomMetalKernel.parse(valid)
    #expect(parsed.inputs[0].values == [.signed(16_777_217), .signed(-3)])

    let invalid = request(inputs: #"[{"shape":[1],"dtype":"int8","values":[128]}]"#)
    #expect(throws: CoreFailure.self) { try EngineCustomMetalKernel.parse(invalid) }
  }

  @Test func appliesSourceAndShapeLimitsBeforeCreatingArrays() {
    let longSource = String(repeating: "x", count: EngineCustomMetalKernel.maximumSourceBytes + 1)
    let oversizedTensor = request(
      inputs: #"[{"shape":[250001],"dtype":"float32","values":[]}]"#)
    let excessiveRank = request(
      inputs: #"[{"shape":[1,1,1,1,1,1,1,1,1],"dtype":"float32","values":[1]}]"#)
    #expect(throws: CoreFailure.self) { try EngineCustomMetalKernel.parse(request(source: longSource)) }
    #expect(throws: CoreFailure.self) { try EngineCustomMetalKernel.parse(oversizedTensor) }
    #expect(throws: CoreFailure.self) { try EngineCustomMetalKernel.parse(excessiveRank) }
  }

  @Test func commandWritesOneJsonResponseOrFailsWithoutAResponse() throws {
    let input = Pipe()
    try input.fileHandleForWriting.write(contentsOf: Data("{}".utf8))
    try input.fileHandleForWriting.close()
    let output = Pipe()
    let errorOutput = Pipe()
    let status = EngineCustomMetalKernel.run(input: input.fileHandleForReading,
      output: output.fileHandleForWriting, errorOutput: errorOutput.fileHandleForWriting)
    try output.fileHandleForWriting.close()
    try errorOutput.fileHandleForWriting.close()
    #expect(status != 0)
    let response = try output.fileHandleForReading.readToEnd() ?? Data()
    #expect(response.isEmpty)
    let message = String(decoding: try errorOutput.fileHandleForReading.readToEnd() ?? Data(), as: UTF8.self)
    #expect(message.contains("not valid JSON"))
  }

  @Test func validatesTimeoutAndBoundsCheckingFields() throws {
    let parsed = try EngineCustomMetalKernel.parse(request(extra: #""timeoutMilliseconds":2500,"boundsChecking":true"#))
    #expect(parsed.timeoutMilliseconds == 2500)
    #expect(parsed.boundsChecking == true)
    for extra in [#""timeoutMilliseconds":0"#, #""timeoutMilliseconds":600001"#, #""boundsChecking":"yes""#] {
      #expect(throws: CoreFailure.self) { try EngineCustomMetalKernel.parse(request(extra: extra)) }
    }
    let checked = EngineCustomMetalKernelSupervisor.workerEnvironment(
      boundsChecking: true, parent: ["HOME": "/h", "TMPDIR": "/t", "OPENAI_API_KEY": "secret", "MTL_SHADER_VALIDATION": "0"])
    #expect(checked["MTL_SHADER_VALIDATION"] == "1")
    #expect(checked["MTL_SHADER_VALIDATION_ABORT_ON_FAULT"] == "1")
    #expect(checked["TMPDIR"] == "/t")
    // No HOME: the worker cannot read or write the Engine's persistent Metal pipeline archive.
    #expect(checked["HOME"] == nil)
    #expect(checked["OPENAI_API_KEY"] == nil)
    let unchecked = EngineCustomMetalKernelSupervisor.workerEnvironment(boundsChecking: false, parent: ["MTL_SHADER_VALIDATION": "1"])
    #expect(unchecked["MTL_SHADER_VALIDATION"] == nil)
  }

  /// Runs the supervisor against a shell stand-in for the worker process.
  private func supervise(_ script: String, extra: String = "", cancelAfter: Double? = nil)
    throws -> (status: Int32, output: String, errors: String) {
    let supervisor = EngineCustomMetalKernelSupervisor(
      executable: URL(fileURLWithPath: "/bin/sh"), arguments: ["-c", script])
    let input = Pipe(), output = Pipe(), errors = Pipe()
    try input.fileHandleForWriting.write(contentsOf: request(extra: extra))
    try input.fileHandleForWriting.close()
    if let cancelAfter {
      DispatchQueue.global().asyncAfter(deadline: .now() + cancelAfter) { supervisor.cancel() }
    }
    let status = supervisor.run(input: input.fileHandleForReading, output: output.fileHandleForWriting,
      errorOutput: errors.fileHandleForWriting)
    try output.fileHandleForWriting.close()
    try errors.fileHandleForWriting.close()
    return (status,
      String(decoding: try output.fileHandleForReading.readToEnd() ?? Data(), as: UTF8.self),
      String(decoding: try errors.fileHandleForReading.readToEnd() ?? Data(), as: UTF8.self))
  }

  @Test func supervisorForwardsOneValidatedWorkerResult() throws {
    let result = try supervise(#"cat >/dev/null; echo '{"name":"copy4","object":"orvlet.metal-kernel","outputs":[]}'"#)
    #expect(result.status == 0)
    #expect(result.output == #"{"name":"copy4","object":"orvlet.metal-kernel","outputs":[]}"# + "\n")
    let extraLine = try supervise(#"cat >/dev/null; echo '{"object":"orvlet.metal-kernel"}'; echo '{}'"#)
    #expect(extraLine.status == 1)
    #expect(extraLine.output.isEmpty)
  }

  @Test func supervisorRefusesInvalidRequestsBeforeStartingAWorker() throws {
    let supervisor = EngineCustomMetalKernelSupervisor(
      executable: URL(fileURLWithPath: "/bin/sh"), arguments: ["-c", "touch /nonexistent-should-not-run"])
    let input = Pipe(), output = Pipe(), errors = Pipe()
    try input.fileHandleForWriting.write(contentsOf: request(inputNames: #"["a b"]"#))
    try input.fileHandleForWriting.close()
    let status = supervisor.run(input: input.fileHandleForReading, output: output.fileHandleForWriting,
      errorOutput: errors.fileHandleForWriting)
    try errors.fileHandleForWriting.close()
    #expect(status == 1)
    let message = String(decoding: try errors.fileHandleForReading.readToEnd() ?? Data(), as: UTF8.self)
    #expect(message.contains("Metal identifiers"))
  }

  @Test func supervisorForwardsWorkerDiagnosticsAndStatus() throws {
    let result = try supervise("cat >/dev/null; echo 'orvlet-engine metal-kernel: program_source:3:1: error: x' >&2; exit 1")
    #expect(result.status == 1)
    #expect(result.output.isEmpty)
    #expect(result.errors.contains("program_source:3:1: error"))
  }

  @Test func supervisorReportsAWorkerKilledByAFault() throws {
    let result = try supervise("cat >/dev/null; echo '[METAL] Command buffer execution failed' >&2; kill -ABRT $$")
    #expect(result.status == 1)
    #expect(result.output.isEmpty)
    #expect(result.errors.contains("[METAL] Command buffer execution failed"))
    #expect(result.errors.contains("signal 6"))
  }

  @Test func supervisorRejectsAResultAfterAShaderValidationReport() throws {
    let result = try supervise(#"cat >/dev/null; echo '{"object":"orvlet.metal-kernel"}'; echo 'Invalid Metal usage: Invalid load' >&2"#)
    #expect(result.status == 1)
    #expect(result.output.isEmpty)
    #expect(result.errors.contains("invalid memory access"))
  }

  @Test func supervisorStopsAWorkerAtTheDeadline() throws {
    let started = Date()
    let result = try supervise("cat >/dev/null; exec sleep 30", extra: #""timeoutMilliseconds":200"#)
    #expect(result.status == EngineCustomMetalKernelSupervisor.timeoutStatus)
    #expect(result.errors.contains("did not finish within 200 ms"))
    #expect(Date().timeIntervalSince(started) < 10)
  }

  @Test func supervisorCancelsARunningWorker() throws {
    let started = Date()
    let result = try supervise("cat >/dev/null; exec sleep 30", cancelAfter: 0.2)
    #expect(result.status == EngineCustomMetalKernelSupervisor.cancelledStatus)
    #expect(result.output.isEmpty)
    #expect(result.errors.contains("cancelled"))
    #expect(Date().timeIntervalSince(started) < 10)
  }

  #if arch(arm64)
    @Test func commandCompilesAndEvaluatesInlineMSLThroughMLX() throws {
      let requestData = request(
        source: "uint elem = thread_position_in_grid.x; T value = input[elem]; out[elem] = metal::exp(value);",
        extra: #""template":[{"name":"T","value":"float32"}]"#)
      let input = Pipe()
      try input.fileHandleForWriting.write(contentsOf: requestData)
      try input.fileHandleForWriting.close()
      let output = Pipe()
      let errorOutput = Pipe()
      let status = EngineCustomMetalKernel.run(input: input.fileHandleForReading,
        output: output.fileHandleForWriting, errorOutput: errorOutput.fileHandleForWriting)
      try output.fileHandleForWriting.close()
      try errorOutput.fileHandleForWriting.close()
      #expect(status == 0)
      let responseData = try #require(try output.fileHandleForReading.readToEnd())
      let response = try #require(JSONSerialization.jsonObject(with: responseData) as? [String: Any])
      #expect(response["object"] as? String == "orvlet.metal-kernel")
      let outputs = try #require(response["outputs"] as? [[String: Any]])
      #expect(outputs.first?["shape"] as? [Int] == [4])
      let actual = try #require(outputs.first?["values"] as? [Double])
      #expect(actual.count == 4)
      let expected = [2.718_281_7, 7.389_056, 20.085_537, 54.598_15]
      #expect(zip(actual, expected).allSatisfy { pair in abs(pair.0 - pair.1) < 0.001 })
      let diagnostics = try errorOutput.fileHandleForReading.readToEnd() ?? Data()
      #expect(diagnostics.isEmpty)
    }

    @Test func invalidMSLFailsTheCommandWithoutTerminatingTheProcess() throws {
      let input = Pipe()
      try input.fileHandleForWriting.write(contentsOf: request(source: "this is not msl;"))
      try input.fileHandleForWriting.close()
      let output = Pipe()
      let errorOutput = Pipe()
      let status = EngineCustomMetalKernel.run(input: input.fileHandleForReading,
        output: output.fileHandleForWriting, errorOutput: errorOutput.fileHandleForWriting)
      try output.fileHandleForWriting.close()
      try errorOutput.fileHandleForWriting.close()
      #expect(status == 1)
      #expect((try output.fileHandleForReading.readToEnd() ?? Data()).isEmpty)
      let message = String(decoding: try errorOutput.fileHandleForReading.readToEnd() ?? Data(), as: UTF8.self)
      #expect(message.contains("compilation or execution failed"))
    }

    /// The built `orvlet-engine` next to the test bundle (or `ORVLET_ENGINE_TEST_BINARY`).
    static func engineBinary() -> URL? {
      if let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_BINARY"] { return URL(fileURLWithPath: path) }
      for bundle in Bundle.allBundles where bundle.bundlePath.hasSuffix(".xctest") {
        let url = bundle.bundleURL.deletingLastPathComponent().appendingPathComponent("orvlet-engine")
        if FileManager.default.isExecutableFile(atPath: url.path) { return url }
      }
      return nil
    }

    static func endlessRequest(timeoutMilliseconds: Int) -> Data {
      Data(("{\"name\":\"endless\",\"inputNames\":[\"input\"],\"outputNames\":[\"output\"],"
        + "\"source\":\"uint elem = thread_position_in_grid.x; volatile device float* cell = (volatile device float*)&output[elem]; "
        + "cell[0] = input[elem]; while (cell[0] > -1.0f) { cell[0] = cell[0] + 1.0f; }\","
        + "\"inputs\":[{\"shape\":[4],\"dtype\":\"float32\",\"values\":[1,2,3,4]}],\"grid\":[4,1,1],\"threadGroup\":[4,1,1],"
        + "\"outputShapes\":[[4]],\"outputDTypes\":[\"float32\"],\"timeoutMilliseconds\":\(timeoutMilliseconds)}").utf8)
    }

    static func children(of pid: Int32) throws -> [Int32] {
      let pgrep = Process(), output = Pipe()
      pgrep.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep")
      pgrep.arguments = ["-P", String(pid)]
      pgrep.standardOutput = output
      try pgrep.run()
      pgrep.waitUntilExit()
      let text = String(decoding: try output.fileHandleForReading.readToEnd() ?? Data(), as: UTF8.self)
      return text.split(whereSeparator: \.isNewline).compactMap { Int32($0) }
    }

    /// Killing only the supervisor (SIGKILL, so it cannot clean up) must not leave an endless
    /// kernel running in an orphaned worker.
    @Test func workerExitsWhenItsSupervisorIsKilled() throws {
      guard let binary = Self.engineBinary() else {
        print("[metal-kernel] skipped: no built orvlet-engine next to the tests")
        return
      }
      let supervisor = Process(), input = Pipe()
      supervisor.executableURL = binary
      supervisor.arguments = ["metal-kernel"]
      supervisor.standardInput = input
      supervisor.standardOutput = FileHandle.nullDevice
      supervisor.standardError = FileHandle.nullDevice
      try supervisor.run()
      try input.fileHandleForWriting.write(contentsOf: Self.endlessRequest(timeoutMilliseconds: 60_000))
      try input.fileHandleForWriting.close()
      var worker: Int32?
      let started = Date()
      while worker == nil, Date().timeIntervalSince(started) < 20 {
        worker = try Self.children(of: supervisor.processIdentifier).first
        if worker == nil { usleep(50_000) }
      }
      defer { if let worker, kill(worker, 0) == 0 { kill(worker, SIGKILL) } }
      let workerPID = try #require(worker, "the supervisor never started a worker")
      // Let the worker reach the endless kernel before the supervisor dies.
      usleep(1_500_000)
      #expect(kill(workerPID, 0) == 0)
      kill(supervisor.processIdentifier, SIGKILL)
      supervisor.waitUntilExit()
      let killed = Date()
      while kill(workerPID, 0) == 0, Date().timeIntervalSince(killed) < 2 { usleep(20_000) }
      let seconds = Date().timeIntervalSince(killed)
      print("[metal-kernel] worker \(workerPID) gone \(String(format: "%.3f", seconds)) s after the supervisor's SIGKILL: \(kill(workerPID, 0) != 0)")
      #expect(kill(workerPID, 0) != 0, "the orphaned worker is still running \(seconds) s after its supervisor died")
    }

    /// The worker enforces the request deadline itself, without its supervisor.
    @Test func workerStopsAnEndlessKernelAtItsOwnDeadline() throws {
      guard let binary = Self.engineBinary() else {
        print("[metal-kernel] skipped: no built orvlet-engine next to the tests")
        return
      }
      let worker = Process(), input = Pipe(), errors = Pipe()
      worker.executableURL = binary
      worker.arguments = [EngineCustomMetalKernelSupervisor.workerArgument]
      worker.standardInput = input
      worker.standardOutput = FileHandle.nullDevice
      worker.standardError = errors
      let started = Date()
      try worker.run()
      try input.fileHandleForWriting.write(contentsOf: Self.endlessRequest(timeoutMilliseconds: 300))
      try input.fileHandleForWriting.close()
      let watchdog = DispatchWorkItem { if worker.isRunning { kill(worker.processIdentifier, SIGKILL) } }
      DispatchQueue.global().asyncAfter(deadline: .now() + 30, execute: watchdog)
      worker.waitUntilExit()
      watchdog.cancel()
      let seconds = Date().timeIntervalSince(started)
      let message = String(decoding: try errors.fileHandleForReading.readToEnd() ?? Data(), as: UTF8.self)
      print("[metal-kernel] worker deadline: status \(worker.terminationStatus) after \(String(format: "%.3f", seconds)) s")
      #expect(worker.terminationReason == .exit && worker.terminationStatus == EngineCustomMetalKernelSupervisor.timeoutStatus)
      #expect(message.contains("stopped itself"))
      #expect(seconds < 20)
    }

    @Test func compileErrorsBecomeDiagnosticsInsteadOfTerminatingTheProcess() throws {
      let parsed = try EngineCustomMetalKernel.parse(request(source: "uint elem = thread_position_in_grid.x; out[elem] = undefined_symbol;"))
      do {
        _ = try EngineCustomMetalKernel.execute(parsed)
        Issue.record("A kernel that does not compile must fail.")
      } catch let failure as CoreFailure {
        #expect(failure.code == "kernel_failed")
        #expect(failure.message.contains("error: use of undeclared identifier 'undefined_symbol'"))
        #expect(!failure.message.contains("transforms.cpp"))
      }
    }
  #endif
}
