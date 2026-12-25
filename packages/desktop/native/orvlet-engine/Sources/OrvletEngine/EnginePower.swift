// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Dispatch
import Foundation
import IOKit
import IOKit.ps
import MLX
import MLXLMCommon

/// Power modes (specs/orvlet-engine-power-and-diagnostics.md, rows 1217 and 522). Public macOS APIs
/// only: `ProcessInfo.thermalState`, `isLowPowerModeEnabled` and IOKit's power-source API. There is no
/// fan control.
enum EnginePowerMode: String, Codable, Sendable, CaseIterable {
  case performance, balanced, quiet

  /// A missing or unknown stored value reads as Balanced.
  init(option: String?) { self = option.flatMap(Self.init(rawValue:)) ?? .balanced }
}

enum EnginePowerSource: String, Codable, Sendable { case ac, battery, unknown }

/// What macOS reports that the policy depends on.
struct EnginePowerConditions: Codable, Sendable, Equatable {
  /// 0 nominal, 1 fair, 2 serious, 3 critical.
  var thermalState: UInt32
  var lowPowerMode: Bool
  var powerSource: EnginePowerSource
  /// Watts the internal battery is giving up now, rounded down to a multiple of 5; nil when there is no
  /// battery, it is charging or idle, or macOS does not report it (row 1217).
  var batteryDischargeWatts: Int? = nil

  static let nominal = Self(thermalState: 0, lowPowerMode: false, powerSource: .ac)

  static func read(discharge: () -> Int? = { EnginePowerConditions.readBatteryDischargeWatts() }) -> Self {
    let process = NativeSystemConditions.readProcessState()
    return Self(thermalState: process.thermalState, lowPowerMode: process.lowPowerMode, powerSource: readPowerSource(),
      batteryDischargeWatts: discharge())
  }

  /// IOKit's providing power source: AC, battery, or unknown when macOS reports neither.
  static func readPowerSource() -> EnginePowerSource {
    guard let snapshot = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
      let type = IOPSGetProvidingPowerSourceType(snapshot)?.takeUnretainedValue() as String? else { return .unknown }
    if type == kIOPMACPowerKey { return .ac }
    if type == kIOPMBatteryPowerKey { return .battery }
    return .unknown
  }

  /// The battery's discharge rate from the public IOKit registry: the `AppleSmartBattery` service's
  /// `Amperage` (mA, negative while discharging) times its `Voltage` (mV). Nil without a battery or
  /// when it is not discharging.
  static func readBatteryDischargeWatts() -> Int? {
    let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSmartBattery"))
    guard service != IO_OBJECT_NULL else { return nil }
    defer { IOObjectRelease(service) }
    func number(_ key: String) -> NSNumber? {
      IORegistryEntryCreateCFProperty(service, key as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? NSNumber
    }
    guard let amperage = number("Amperage"), let voltage = number("Voltage") else { return nil }
    return dischargeWatts(amperageBits: amperage.uint64Value, millivolts: voltage.int64Value)
  }

  /// IOKit stores the signed amperage as an unsigned 64-bit pattern.
  static func dischargeWatts(amperageBits: UInt64, millivolts: Int64) -> Int? {
    let milliamps = Int64(bitPattern: amperageBits)
    guard milliamps < 0, millivolts > 0, milliamps > -100_000, millivolts < 100_000 else { return nil }
    // Whole 5 W steps, so the 30 s reading does not report every small fluctuation as a change.
    return Int((-milliamps) * millivolts / 1_000_000) / 5 * 5
  }
}

/// The resolved policy: how much of each second decode may work, and whether background jobs wait.
struct EnginePowerStatus: Codable, Sendable, Equatable {
  let mode: EnginePowerMode
  /// 0 < dutyCycle ≤ 1; 1 is no throttling.
  let dutyCycle: Double
  let backgroundPaused: Bool
  /// The most decode slots (requests decoded together in one batch) new work may use; nil is no
  /// limit. Applies only to models loaded with more than one slot (row 1217).
  var decodeSlotLimit: Int? = nil
  /// `thermal-serious`, `thermal-critical`, `low-power-mode`, `battery`, `battery-drain`, `quiet`.
  let reasons: [String]
  let conditions: EnginePowerConditions

  init(mode: EnginePowerMode, dutyCycle: Double, backgroundPaused: Bool, decodeSlotLimit: Int? = nil,
    reasons: [String], conditions: EnginePowerConditions) {
    self.mode = mode; self.dutyCycle = dutyCycle; self.backgroundPaused = backgroundPaused
    self.decodeSlotLimit = decodeSlotLimit; self.reasons = reasons; self.conditions = conditions
  }

  /// The decode slots admitted now out of `configured`: never fewer than one.
  func admittedDecodeSlots(configured: Int) -> Int {
    let slots = max(1, configured)
    return decodeSlotLimit.map { min(slots, max(1, $0)) } ?? slots
  }
}

enum EnginePowerPolicy {
  /// Battery discharge at or above this many watts limits batched decode to two slots, and at or
  /// above `heavyDrainWatts` to one (Balanced only).
  static let drainWatts = 25
  static let heavyDrainWatts = 45

  /// The policy table (the lowest duty cycle and the lowest slot limit of the rows that apply win).
  static func resolve(mode: EnginePowerMode, conditions: EnginePowerConditions) -> EnginePowerStatus {
    resolveTuned(mode: mode, conditions: conditions, tuning: nil)
  }

  /// Row 3010: `tuning` replaces the thermal rows only for a fanless MacBook Neo profile, whose
  /// tuned thermal state starts at `fair`; every other profile keeps the table above unchanged.
  static func resolveTuned(mode: EnginePowerMode, conditions: EnginePowerConditions, tuning: ChipTuning?) -> EnginePowerStatus {
    var duty = 1.0, background = false, reasons: [String] = [], slots: Int?
    func limit(_ value: Int) { slots = min(slots ?? value, value) }
    let serious = conditions.thermalState == 2, critical = conditions.thermalState >= 3
    let fanless = tuning?.thermal.startsAtState == 1
    switch mode {
    case .performance:
      break
    case .balanced:
      if conditions.powerSource == .battery { background = true; reasons.append("battery") }
      if let watts = conditions.batteryDischargeWatts, watts >= drainWatts {
        limit(watts >= heavyDrainWatts ? 1 : 2); background = true; reasons.append("battery-drain")
      }
      if conditions.lowPowerMode { duty = min(duty, 0.75); limit(1); background = true; reasons.append("low-power-mode") }
      if fanless, let tuned = tuning?.thermalPolicy(mode: .balanced, thermalState: conditions.thermalState) {
        duty = min(duty, tuned.dutyCycle)
        if let tunedSlots = tuned.decodeSlots { limit(tunedSlots) }
        if tuned.background { background = true }
        if let reason = tuned.reason { reasons.append(reason) }
      } else {
        if serious { duty = min(duty, 0.75); limit(2); background = true; reasons.append("thermal-serious") }
        if critical { duty = min(duty, 0.5); limit(1); background = true; reasons.append("thermal-critical") }
      }
    case .quiet:
      duty = 0.5; background = true; reasons.append("quiet"); limit(1)
      if fanless, let tuned = tuning?.thermalPolicy(mode: .quiet, thermalState: conditions.thermalState) {
        // The tuned table can only lower Quiet's ceiling, never raise it (row 3010: the mode
        // semantics stay; a hotter Mac must never run faster).
        duty = min(duty, tuned.dutyCycle)
        if let reason = tuned.reason { reasons.append(reason) }
      } else if serious || critical {
        duty = 1.0 / 3.0
        reasons.append(critical ? "thermal-critical" : "thermal-serious")
      }
    }
    return EnginePowerStatus(mode: mode, dutyCycle: duty, backgroundPaused: background, decodeSlotLimit: slots,
      reasons: reasons, conditions: conditions)
  }
}

/// Waits so that work ÷ (work + wait) stays at the duty cycle. One per generation.
struct EngineDutyPacer {
  static let maximumWait: Duration = .seconds(1)
  private var last: ContinuousClock.Instant?
  /// The wait handed out and when it began, to measure how long the sleep really took.
  private var pending: (wait: Duration, from: ContinuousClock.Instant)?
  /// Time slept beyond what was asked (macOS timer slack), repaid from later waits so the realized
  /// busy share stays at the duty cycle.
  private(set) var oversleep: Duration = .zero

  /// The wait before the next step, given the time now and the duty cycle; records the step.
  mutating func wait(now: ContinuousClock.Instant, dutyCycle: Double) -> Duration {
    defer { last = now }
    pending = nil
    guard let last, dutyCycle > 0, dutyCycle < 1 else { return .zero }
    let work = last.duration(to: now)
    guard work > .zero else { return .zero }
    let wait = min(Self.maximumWait, work * ((1 - dutyCycle) / dutyCycle))
    let repaid = min(wait, oversleep)
    oversleep -= repaid
    let asked = wait - repaid
    if asked > .zero { pending = (asked, now) }
    return asked
  }

  /// After waiting: the next step's work starts now, not before the wait.
  mutating func resumed(at now: ContinuousClock.Instant) {
    if let pending {
      let extra = pending.from.duration(to: now) - pending.wait
      if extra > .zero { oversleep = min(Self.maximumWait, oversleep + extra) }
      self.pending = nil
    }
    last = now
  }
}

/// The engine's power state: the mode from Orvlet's settings, the observed conditions and the
/// resolved policy. Read at every sampling step, so it takes a lock only for a copy.
final class EnginePower: @unchecked Sendable {
  /// The engine's one instance; creating it installs the GGUF loop's duty-cycle source.
  static let shared: EnginePower = {
    let power = EnginePower()
    lab_gguf_set_duty_source { EnginePower.shared.dutyCycle }
    lab_gguf_set_slot_limit_source { Int32(clamping: EnginePower.shared.decodeSlotLimit ?? 0) }
    return power
  }()

  private let lock = NSLock()
  private var mode = EnginePowerMode.balanced
  private var conditions = EnginePowerConditions.nominal
  private var resolved = EnginePowerPolicy.resolveTuned(mode: .balanced, conditions: .nominal,
    tuning: ChipTuning.isEnabled ? ChipTuning.current : nil)
  private let tuning: ChipTuning? = ChipTuning.isEnabled ? ChipTuning.current : nil
  private var listener: (@Sendable (EnginePowerStatus) -> Void)?
  private var observers: [NSObjectProtocol] = []
  private var timer: DispatchSourceTimer?
  private let queue = DispatchQueue(label: "com.orvlet.engine.power", qos: .utility)

  var status: EnginePowerStatus { lock.withLock { resolved } }
  var dutyCycle: Double { lock.withLock { resolved.dutyCycle } }
  /// The policy's decode slot limit (nil: none); read before each batched admission.
  var decodeSlotLimit: Int? { lock.withLock { resolved.decodeSlotLimit } }
  /// Engine-side background work (none today) must check this before it starts.
  var backgroundPaused: Bool { lock.withLock { resolved.backgroundPaused } }

  /// Starts observing macOS: thermal and power-state notifications and a 30 s power-source read.
  func start(onChange: @escaping @Sendable (EnginePowerStatus) -> Void) {
    lock.withLock { listener = onChange }
    let center = NotificationCenter.default
    for name in [ProcessInfo.thermalStateDidChangeNotification, Notification.Name.NSProcessInfoPowerStateDidChange] {
      let observer = center.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in self?.refresh() }
      lock.withLock { observers.append(observer) }
    }
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + 30, repeating: 30, leeway: .seconds(5))
    timer.setEventHandler { [weak self] in self?.record(EnginePowerConditions.read()) }
    timer.activate()
    lock.withLock { self.timer = timer }
    // The first report always goes out, so Main knows the policy after `ready`.
    queue.async { [weak self] in self?.record(EnginePowerConditions.read(), force: true) }
  }

  func refresh() { queue.async { [weak self] in self?.record(EnginePowerConditions.read()) } }

  /// Sets the mode from Orvlet's settings (`powerMode`).
  func setMode(_ option: String?) {
    let next = EnginePowerMode(option: option)
    update { $0.mode = next }
  }

  /// Records observed conditions (also used by tests).
  func record(_ observed: EnginePowerConditions, force: Bool = false) {
    update(force: force) { $0.conditions = observed }
  }

  private struct State { var mode: EnginePowerMode; var conditions: EnginePowerConditions }

  private func update(force: Bool = false, _ change: (inout State) -> Void) {
    let (changed, status, sink): (Bool, EnginePowerStatus, (@Sendable (EnginePowerStatus) -> Void)?) = lock.withLock {
      var state = State(mode: mode, conditions: conditions)
      change(&state)
      mode = state.mode; conditions = state.conditions
      let next = EnginePowerPolicy.resolveTuned(mode: mode, conditions: conditions, tuning: tuning)
      let changed = next != resolved
      resolved = next
      return (changed, next, listener)
    }
    if changed || force { sink?(status) }
  }
}

/// Throttles MLX decode to the power policy's duty cycle (a no-op at 100 %). One per iterator: the
/// sampling chain's factory makes a fresh one for every generation.
final class EnginePowerPacingProcessor: LogitProcessor, @unchecked Sendable {
  private var pacer = EngineDutyPacer()
  private let dutyCycle: @Sendable () -> Double

  init(dutyCycle: @escaping @Sendable () -> Double = { EnginePower.shared.dutyCycle }) { self.dutyCycle = dutyCycle }

  func prompt(_ prompt: MLXArray) {}
  func process(logits: MLXArray) -> MLXArray {
    let duty = dutyCycle()
    let wait = pacer.wait(now: .now, dutyCycle: duty)
    if wait > .zero {
      let components = wait.components
      usleep(useconds_t(clamping: components.seconds * 1_000_000 + components.attoseconds / 1_000_000_000_000))
      pacer.resumed(at: .now)
    }
    return logits
  }
  func didSample(token: MLXArray) {}
  func copy() -> EnginePowerPacingProcessor { EnginePowerPacingProcessor(dutyCycle: dutyCycle) }
}
