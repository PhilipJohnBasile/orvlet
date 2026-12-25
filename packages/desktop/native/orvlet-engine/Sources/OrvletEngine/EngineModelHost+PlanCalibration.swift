// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation

extension EngineModelHost {
  func preparePlanCalibration(target: HubModelDetails, model: String?) async throws -> EnginePlanMeasurements.Snapshot {
    guard target.source == .huggingface, target.format == "mlx", target.unavailableReason == nil,
      target.planCalibrationShape == .init(profile: "qwen3-0.6b-bf16-g64-v1", bits: 8),
      HubCatalog.validHash(target.revision, length: 40), !target.files.isEmpty, target.files.count <= 4096 else {
      throw EngineBenchmark.invalid("Calibration currently supports the declared dense Qwen3 0.6B bfloat16/group-64 8-bit target only.")
    }
    let state = await status()
    guard let name = model ?? state.model?.id, let snapshot = try await preparePlanBenchmark(name),
      snapshot.evidence.artifact.format == "mlx", snapshot.evidence.artifact.source == .huggingface, snapshot.evidence.residency == "resident",
      snapshot.evidence.contextTokens == 4096, snapshot.evidence.kvBits == 16 else {
      throw EngineBenchmark.invalid("Load the matching official 4-bit Qwen3 0.6B baseline with normal defaults, 4K context and FP16 KV first.")
    }
    let url = snapshot.root.appendingPathComponent("config.json")
    let read = Task.detached(priority: .utility) { () throws -> EnginePlanCalibration.Shape? in
      try Task.checkCancellation()
      let handle = try FileHandle(forReadingFrom: url); defer { try? handle.close() }
      let bytes = try handle.read(upToCount: 64 * 1024 + 1) ?? Data()
      guard bytes.count <= 64 * 1024 else { return nil }
      return EnginePlanCalibration.Shape.parse(try JSONSerialization.jsonObject(with: bytes))
    }
    let shape = try await withTaskCancellationHandler { try await read.value } onCancel: { read.cancel() }
    guard shape == .init(profile: "qwen3-0.6b-bf16-g64-v1", bits: 4),
      await finishPlanBenchmark(snapshot) == snapshot.evidence else {
      throw EngineBenchmark.invalid("The loaded source is not the matching immutable 4-bit calibration baseline.")
    }
    return snapshot
  }

  func calibratePlan(receipt: EngineBenchmark.Receipt, target: HubModelDetails,
    snapshot: EnginePlanMeasurements.Snapshot) async throws -> EnginePlanCalibration.Record {
    guard !gateBusy else { throw CoreFailure(code: "busy", message: "The Engine became busy before calibration. Try again when it is idle.") }
    try await acquire(); defer { release() }
    guard receipt.planEvidence == snapshot.evidence, await finishPlanBenchmark(snapshot) == snapshot.evidence,
      receipt.model.weightsBytes == 335372288,
      let observed = EnginePlanCalibration.observedMedian(receipt) else {
      throw EngineBenchmark.invalid("The baseline has no matching qualified fresh-cache raw decode measurement.")
    }
    let lease = try reservePlanCalibrationMemory()
    defer { withExtendedLifetime(lease) {} }
    EngineGPUPowerLimit.shared.beginBenchmark(); defer { EngineGPUPowerLimit.shared.endBenchmark() }
    let work = Task.detached(priority: .userInitiated) {
      let deadline = ContinuousClock.now.advanced(by: .seconds(60))
      let source = try EnginePlanCalibration.reference(.init(profile: "qwen3-0.6b-bf16-g64-v1", bits: 4), deadline: deadline)
      let target = try EnginePlanCalibration.reference(.init(profile: "qwen3-0.6b-bf16-g64-v1", bits: 8), deadline: deadline)
      return (source, target)
    }
    let (source, reference) = try await withTaskCancellationHandler { try await work.value } onCancel: { work.cancel() }
    guard source.parameterBytes == Int(receipt.model.weightsBytes), reference.parameterBytes == 633364480,
      let sourceRate = source.median, let targetRate = reference.median,
      await finishPlanBenchmark(snapshot) == snapshot.evidence else {
      throw EngineBenchmark.invalid("The calibration source, runtime or working profile changed; no estimate was recorded.")
    }
    let rate = targetRate * observed / sourceRate
    guard rate.isFinite, rate > 0 else { throw EngineBenchmark.invalid("Calibration produced no valid rate.") }
    let artifact = EnginePlanMeasurements.Artifact(source: target.source, repository: target.id, revision: target.revision,
      format: target.format, variant: nil, files: target.files.sorted { $0.path < $1.path })
    let point = EnginePlanCalibration.Point(source: target.source, repository: target.id, revision: target.revision,
      originRepository: snapshot.evidence.artifact.repository, originRevision: snapshot.evidence.artifact.revision,
      method: EnginePlanCalibration.method, tokensPerSecond: rate, contextTokens: 4096, kvBits: 16,
      budgetBytes: snapshot.evidence.budgetBytes, machine: receipt.machine.chip, measuredAt: receipt.createdAt,
      sourceRawMedian: observed, sourceReferenceMedian: sourceRate, targetReferenceMedian: targetRate)
    return .init(target: artifact, sourceReference: source, targetReference: reference, point: point)
  }
}
