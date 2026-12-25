// Orvlet voice helper: on-device dictation for the composer and Quick Entry (specs/voice-input.md).
//
// Spawned by Electron Main. Captures the microphone with AVAudioEngine and recognizes speech with
// Apple's on-device recognizers only: SpeechAnalyzer + DictationTranscriber on macOS 26 and later,
// SFSpeechRecognizer with requiresOnDeviceRecognition on macOS 14-25. It never uses server-based
// recognition. The audio engine is never started unless microphone access is already granted, so
// the only macOS prompts come from the explicit `requestPermission` method.

import AVFoundation
import AudioToolbox
import CoreAudio
import CoreMedia
import Foundation
import Speech

// MARK: - Output

final class OutputWriter: @unchecked Sendable {
    private let lock = NSLock()

    func line(_ text: String) {
        lock.lock()
        defer { lock.unlock() }
        FileHandle.standardOutput.write(Data((text + "\n").utf8))
    }
}

let output = OutputWriter()

func diagnostic(_ message: String) {
    FileHandle.standardError.write(Data("[voice] \(message)\n".utf8))
}

func useAnalyzerEngine() -> Bool {
    if #available(macOS 26, *) { return true }
    return false
}

func locale(for tag: String) -> Locale {
    tag == "system" ? Locale.current : Locale(identifier: tag)
}

func bcp47(_ locale: Locale) -> String {
    locale.identifier(.bcp47)
}

// MARK: - Audio sources

/// Delivers PCM buffers in `format` (converted when the source format differs).
protocol AudioSource: AnyObject {
    func start(format: AVAudioFormat?, onBuffer: @escaping (AVAudioPCMBuffer) -> Void) throws
    func stop()
    /// Called at most once, from any thread, when the input device goes away under a running
    /// capture (protocol 5). The source has already stopped; the session ends with the error.
    var onLost: ((VoiceHelperError) -> Void)? { get set }
}

/// Whether a Core Audio device still exists (`kAudioDevicePropertyDeviceIsAlive`).
private func audioDeviceIsAlive(_ device: AudioObjectID) -> Bool {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyDeviceIsAlive,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var alive: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &alive) == noErr else { return false }
    return alive != 0
}

/// Converts one buffer. Returns nil when conversion fails.
/// When `source` has multiple channels (such as the 9-channel Float32 format returned by
/// `AVAudioInputNode.setVoiceProcessingEnabled(true)`), extracts channel 0 into a mono Float32
/// buffer before `AVAudioConverter` runs, since Core Audio's 9-channel discrete layout otherwise
/// produces silent output in mono downmix conversion.
final class BufferConverter {
    private let converter: AVAudioConverter?
    private let monoExtractFormat: AVAudioFormat?
    private let target: AVAudioFormat

    init(from source: AVAudioFormat, to target: AVAudioFormat) {
        self.target = target
        if source == target {
            self.monoExtractFormat = nil
            self.converter = nil
            return
        }
        if source.channelCount > 1, source.commonFormat == .pcmFormatFloat32,
           let mono = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: source.sampleRate, channels: 1, interleaved: false) {
            self.monoExtractFormat = mono
            self.converter = mono == target ? nil : AVAudioConverter(from: mono, to: target)
        } else {
            self.monoExtractFormat = nil
            self.converter = AVAudioConverter(from: source, to: target)
        }
    }

    private func extractMonoFloatChannel0(_ buffer: AVAudioPCMBuffer, mono: AVAudioFormat) -> AVAudioPCMBuffer? {
        let frames = Int(buffer.frameLength)
        guard frames > 0, let monoBuf = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buffer.frameLength),
              let dst = monoBuf.floatChannelData?[0]
        else { return nil }
        monoBuf.frameLength = buffer.frameLength
        if buffer.format.isInterleaved {
            let stride = max(1, Int(buffer.format.channelCount))
            guard let src = buffer.floatChannelData?[0] else { return nil }
            for i in 0..<frames { dst[i] = src[i * stride] }
        } else {
            guard let src = buffer.floatChannelData?[0] else { return nil }
            dst.update(from: src, count: frames)
        }
        return monoBuf
    }

    func convert(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        let inputBuffer: AVAudioPCMBuffer
        if let monoExtractFormat {
            guard let mono = extractMonoFloatChannel0(buffer, mono: monoExtractFormat) else { return nil }
            inputBuffer = mono
        } else {
            inputBuffer = buffer
        }
        guard let converter else { return inputBuffer }
        let ratio = target.sampleRate / inputBuffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(inputBuffer.frameLength) * ratio) + 1024
        guard let converted = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return nil }
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: converted, error: &error) { _, inputStatus in
            if supplied {
                inputStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            inputStatus.pointee = .haveData
            return inputBuffer
        }
        if status == .error || error != nil { return nil }
        return converted
    }
}

// MARK: - Input devices (Core Audio)

private func audioObjectString(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var address = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let status = withUnsafeMutablePointer(to: &value) { pointer in
        AudioObjectGetPropertyData(object, &address, 0, nil, &size, pointer)
    }
    guard status == noErr, let value else { return nil }
    return value.takeRetainedValue() as String
}

private func hasInputChannels(_ device: AudioObjectID) -> Bool {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: kAudioDevicePropertyScopeInput,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(device, &address, 0, nil, &size) == noErr, size > 0 else { return false }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, raw) == noErr else { return false }
    let buffers = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    return buffers.contains { $0.mNumberChannels > 0 }
}

private func defaultInputDeviceID() -> AudioObjectID? {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var device = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr,
          device != kAudioObjectUnknown
    else { return nil }
    return device
}

/// The connected audio input devices with their Core Audio ids. Reading this list opens no device
/// and shows no prompt; a `--allow-test-audio` helper never calls it.
func listInputDevices() -> [(device: VoiceInputDevice, objectID: AudioObjectID)] {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    let system = AudioObjectID(kAudioObjectSystemObject)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &ids) == noErr else { return [] }
    let defaultID = defaultInputDeviceID()
    return ids.compactMap { id in
        guard hasInputChannels(id), let uid = audioObjectString(id, kAudioDevicePropertyDeviceUID) else { return nil }
        let name = audioObjectString(id, kAudioObjectPropertyName) ?? uid
        return (VoiceInputDevice(id: uid, name: name, isDefault: id == defaultID), id)
    }
}

final class MicrophoneSource: AudioSource, @unchecked Sendable {
    private let engine = AVAudioEngine()
    private let stateLock = NSLock()
    private var running = false
    /// The Core Audio device to capture from; nil is the system default input.
    private let deviceID: AudioObjectID?
    private let voiceProcessingRequested: Bool
    private(set) var voiceProcessingActive = false
    var onLost: ((VoiceHelperError) -> Void)?
    private var configurationObserver: NSObjectProtocol?
    private var aliveListener: (device: AudioObjectID, block: AudioObjectPropertyListenerBlock)?
    /// The input format the tap was installed with; a configuration change that alters it is a loss.
    private var tapFormat: AVAudioFormat?

    init(deviceID: AudioObjectID? = nil, voiceProcessingEnabled: Bool = false) {
        self.deviceID = deviceID
        self.voiceProcessingRequested = voiceProcessingEnabled
    }

    /// Device loss (protocol 5): the engine stops by itself when its input hardware changes or goes
    /// away (`AVAudioEngineConfigurationChange`), and the capturing device reports when it is no
    /// longer alive. Either ends the capture once; nothing is restarted on another device.
    /// A configuration change that is only the echo of switching the input unit to the chosen device
    /// (`configurationChangeIsDeviceLoss`) is logged and ignored; any other change ends the capture.
    private func watchForLoss(device: AudioObjectID?) {
        configurationObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
        ) { [weak self] _ in
            guard let self else { return }
            let isLoss = configurationChangeIsDeviceLoss(
                engineRunning: self.engine.isRunning,
                currentDevice: currentInputDevice(),
                captureDevice: device,
                deviceAlive: device.map(audioDeviceIsAlive) ?? false,
                formatUnchanged: tapFormat.map { $0 == self.engine.inputNode.outputFormat(forBus: 0) } ?? false
            )
            if isLoss {
                lost()
            } else {
                diagnostic("the input configuration changed; still capturing from the same device")
            }
        }
        guard let device else { return }
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsAlive,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            if !audioDeviceIsAlive(device) { self?.lost() }
        }
        if AudioObjectAddPropertyListenerBlock(device, &address, DispatchQueue.global(), block) == noErr {
            aliveListener = (device, block)
        }
    }

    /// The device the engine's input unit is using now, or nil when it cannot be read.
    private func currentInputDevice() -> AudioObjectID? {
        guard let unit = engine.inputNode.audioUnit else { return nil }
        var current = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        guard AudioUnitGetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &current, &size) == noErr,
              current != kAudioObjectUnknown
        else { return nil }
        return current
    }

    private func stopWatching() {
        if let configurationObserver { NotificationCenter.default.removeObserver(configurationObserver) }
        configurationObserver = nil
        if let aliveListener {
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyDeviceIsAlive,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            AudioObjectRemovePropertyListenerBlock(aliveListener.device, &address, DispatchQueue.global(), aliveListener.block)
        }
        aliveListener = nil
    }

    /// Only the first of `stop` and `lost` tears the capture down; a loss after a stop reports nothing.
    private func takeRunning() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        let wasRunning = running
        running = false
        return wasRunning
    }

    private func teardown() {
        stopWatching()
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        if voiceProcessingActive {
            try? engine.inputNode.setVoiceProcessingEnabled(false)
            voiceProcessingActive = false
        }
    }

    private func lost() {
        guard takeRunning() else { return }
        diagnostic("the microphone was disconnected or changed")
        // Not from inside the Core Audio listener or the notification callback that reported it:
        // removing a listener from its own callback can wait on itself.
        DispatchQueue.global().async { [self] in
            teardown()
            onLost?(.deviceLost)
        }
    }

    func start(format: AVAudioFormat?, onBuffer: @escaping (AVAudioPCMBuffer) -> Void) throws {
        let input = engine.inputNode
        if var deviceID, let unit = input.audioUnit {
            let status = AudioUnitSetProperty(
                unit,
                kAudioOutputUnitProperty_CurrentDevice,
                kAudioUnitScope_Global,
                0,
                &deviceID,
                UInt32(MemoryLayout<AudioObjectID>.size)
            )
            if status != noErr {
                throw VoiceHelperError(code: "audio_input_failed", message: "The selected microphone could not be used (\(status)).")
            }
        }
        if voiceProcessingRequested {
            var vpEnabled = false
            do {
                try input.setVoiceProcessingEnabled(true)
                let vpFormat = input.outputFormat(forBus: 0)
                if vpFormat.sampleRate > 0, vpFormat.channelCount > 0 {
                    vpEnabled = true
                } else {
                    diagnostic("hardware voice processing produced an invalid format; falling back to standard input")
                    try? input.setVoiceProcessingEnabled(false)
                }
            } catch {
                diagnostic("hardware voice processing unavailable (\(error.localizedDescription)); falling back to standard input")
                try? input.setVoiceProcessingEnabled(false)
            }
            voiceProcessingActive = vpEnabled
        } else {
            if input.isVoiceProcessingEnabled { try? input.setVoiceProcessingEnabled(false) }
            voiceProcessingActive = false
        }

        var inputFormat = input.outputFormat(forBus: 0)
        if (inputFormat.sampleRate <= 0 || inputFormat.channelCount <= 0), voiceProcessingActive {
            try? input.setVoiceProcessingEnabled(false)
            voiceProcessingActive = false
            inputFormat = input.outputFormat(forBus: 0)
        }
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            throw VoiceHelperError(code: "audio_input_failed", message: "No microphone is available.")
        }

        func installConverterTap(sourceFormat: AVAudioFormat) {
            let converter = BufferConverter(from: sourceFormat, to: format ?? sourceFormat)
            tapFormat = sourceFormat
            input.installTap(onBus: 0, bufferSize: 4096, format: sourceFormat) { buffer, _ in
                if let converted = converter.convert(buffer) { onBuffer(converted) }
            }
        }

        installConverterTap(sourceFormat: inputFormat)
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            if voiceProcessingActive {
                // Retry once without hardware voice processing in case the active device graph refused it at start.
                diagnostic("microphone start with voice processing failed (\(error.localizedDescription)); retrying standard input")
                try? input.setVoiceProcessingEnabled(false)
                voiceProcessingActive = false
                let fallbackFormat = input.outputFormat(forBus: 0)
                guard fallbackFormat.sampleRate > 0, fallbackFormat.channelCount > 0 else {
                    throw VoiceHelperError(code: "audio_input_failed", message: "No microphone is available.")
                }
                installConverterTap(sourceFormat: fallbackFormat)
                engine.prepare()
                do {
                    try engine.start()
                } catch {
                    input.removeTap(onBus: 0)
                    throw VoiceHelperError(code: "audio_input_failed", message: "The microphone could not be started: \(error.localizedDescription)")
                }
            } else {
                throw VoiceHelperError(code: "audio_input_failed", message: "The microphone could not be started: \(error.localizedDescription)")
            }
        }
        stateLock.lock()
        running = true
        stateLock.unlock()
        watchForLoss(device: deviceID ?? defaultInputDeviceID())
    }

    func stop() {
        guard takeRunning() else { return }
        teardown()
    }
}

/// Test input: plays an audio file through the same conversion and recognizer as the microphone,
/// in real time, then silence until stopped. Only allowed with `--allow-test-audio`.
final class FileSource: AudioSource {
    private let url: URL
    private var task: Task<Void, Never>?
    /// `testDeviceLossAfterMs` (protocol 5): the file input reports the microphone as lost after this
    /// many seconds of audio, through the same `onLost` path as a real device.
    private let lossAfter: Double?
    var onLost: ((VoiceHelperError) -> Void)?

    init(path: String, lossAfter: Double? = nil) {
        url = URL(fileURLWithPath: path)
        self.lossAfter = lossAfter
    }

    func start(format: AVAudioFormat?, onBuffer: @escaping (AVAudioPCMBuffer) -> Void) throws {
        let file: AVAudioFile
        do {
            file = try AVAudioFile(forReading: url)
        } catch {
            throw VoiceHelperError(code: "audio_input_failed", message: "The test audio file could not be read.")
        }
        let sourceFormat = file.processingFormat
        let converter = BufferConverter(from: sourceFormat, to: format ?? sourceFormat)
        let chunkFrames = AVAudioFrameCount(sourceFormat.sampleRate / 10)
        let lossAfter = self.lossAfter
        task = Task.detached { [weak self] in
            var reachedEnd = false
            var played = 0.0
            while !Task.isCancelled {
                if let lossAfter, played >= lossAfter {
                    diagnostic("test audio: the microphone is reported as lost")
                    self?.onLost?(.deviceLost)
                    return
                }
                played += Double(chunkFrames) / sourceFormat.sampleRate
                guard let buffer = AVAudioPCMBuffer(pcmFormat: sourceFormat, frameCapacity: chunkFrames) else { return }
                if !reachedEnd {
                    do {
                        try file.read(into: buffer, frameCount: chunkFrames)
                    } catch {
                        reachedEnd = true
                    }
                    if buffer.frameLength == 0 { reachedEnd = true }
                }
                if reachedEnd {
                    // Silence keeps the session open, like a quiet microphone.
                    buffer.frameLength = chunkFrames
                    if let channels = buffer.floatChannelData {
                        for channel in 0..<Int(sourceFormat.channelCount) {
                            channels[channel].update(repeating: 0, count: Int(chunkFrames))
                        }
                    }
                }
                if let converted = converter.convert(buffer) { onBuffer(converted) }
                try? await Task.sleep(nanoseconds: 100_000_000)
            }
        }
    }

    func stop() {
        task?.cancel()
        task = nil
    }
}

// MARK: - Sessions

protocol DictationSession: AnyObject {
    var id: String { get }
    /// Finalizes the audio received so far and returns the final text.
    func stop() async -> String
    func cancel() async
}

/// Shared bookkeeping: the assembler, the time limit and the single `ended` event.
class SessionBase {
    let id: String
    private let lock = NSLock()
    private var assembler = TranscriptAssembler()
    private var ended = false
    var onFinished: ((String) -> Void)?

    init(id: String) {
        self.id = id
    }

    var text: String {
        lock.lock()
        defer { lock.unlock() }
        return assembler.text
    }

    func update(_ change: (inout TranscriptAssembler) -> Void) {
        lock.lock()
        change(&assembler)
        let text = assembler.text
        let wordTimestamps = assembler.wordTimestamps
        let isEnded = ended
        lock.unlock()
        if !isEnded { output.line(transcriptEventLine(session: id, text: text, final: false, words: wordTimestamps)) }
    }

    /// Emits `ended` once; returns false when it was already emitted.
    @discardableResult
    func finish(reason: String, error: VoiceHelperError? = nil) -> Bool {
        lock.lock()
        if ended {
            lock.unlock()
            return false
        }
        ended = true
        let text = assembler.text
        let wordTimestamps = assembler.wordTimestamps
        lock.unlock()
        if reason == "stopped" || reason == "endOfAudio" || reason == "timeLimit" {
            output.line(transcriptEventLine(session: id, text: text, final: true, words: wordTimestamps))
        }
        output.line(endedEventLine(session: id, reason: reason, text: text, error: error))
        onFinished?(id)
        return true
    }
}

@available(macOS 26, *)
private func transcriptWordTimestamps(from value: AttributedString) -> [VoiceWordTimestamp] {
    var words: [VoiceWordTimestamp] = []
    var currentText = ""
    var currentStart: Double?
    var currentEnd: Double?
    var currentHasUntimedText = false
    var previousStart = -Double.infinity
    var previousEnd = -Double.infinity

    func finishWord() {
        guard !currentText.isEmpty, words.count < voiceMaxWordTimestamps else { return }
        var start: Double?
        var end: Double?
        if !currentHasUntimedText, let candidateStart = currentStart, let candidateEnd = currentEnd,
           candidateStart >= previousStart, candidateEnd >= previousEnd {
            start = candidateStart
            end = candidateEnd
            previousStart = candidateStart
            previousEnd = candidateEnd
        }
        words.append(VoiceWordTimestamp(text: currentText, start: start, end: end))
        currentText = ""
        currentStart = nil
        currentEnd = nil
        currentHasUntimedText = false
    }

    for run in value.runs {
        let fragment = String(value[run.range].characters)
        let audioTimeRange = run[AttributeScopes.SpeechAttributes.TimeRangeAttribute.self]
        let tokenCount = fragment.split(whereSeparator: \.isWhitespace).count
        var timedPiece: (start: Double, end: Double)?
        // Do not copy a phrase range onto each word. Only accept a range attached to one word.
        if tokenCount == 1, let audioTimeRange, audioTimeRange.isValid,
           audioTimeRange.start.isNumeric, audioTimeRange.duration.isNumeric {
            let start = audioTimeRange.start.seconds
            let end = CMTimeRangeGetEnd(audioTimeRange).seconds
            if start.isFinite, end.isFinite, start >= 0, end > start, end <= voiceSessionTimeLimitSeconds {
                timedPiece = (start, end)
            }
        }

        for character in fragment {
            if character.isWhitespace {
                finishWord()
                continue
            }
            currentText.append(character)
            if let timedPiece {
                currentStart = min(currentStart ?? timedPiece.start, timedPiece.start)
                currentEnd = max(currentEnd ?? timedPiece.end, timedPiece.end)
            } else {
                currentHasUntimedText = true
            }
        }
    }
    finishWord()
    return words
}

private func transcriptWordTimestamps(from segments: [SFTranscriptionSegment]) -> [VoiceWordTimestamp] {
    var words: [VoiceWordTimestamp] = []
    var previousStart = -Double.infinity
    var previousEnd = -Double.infinity
    var characters = 0
    for segment in segments {
        let text = segment.substring
        guard !text.isEmpty, words.count < voiceMaxWordTimestamps,
              characters + text.count <= voiceMaxTranscriptCharacters else { break }
        let start = segment.timestamp
        let end = segment.timestamp + segment.duration
        let hasValidRange = start.isFinite && end.isFinite && start >= 0 && end > start &&
            end <= voiceSessionTimeLimitSeconds && start >= previousStart && end >= previousEnd
        if hasValidRange {
            previousStart = start
            previousEnd = end
        }
        words.append(VoiceWordTimestamp(
            text: text,
            start: hasValidRange ? start : nil,
            end: hasValidRange ? end : nil))
        characters += text.count
    }
    return words
}

/// macOS 26+ SpeechTranscriber vs DictationTranscriber module selection and optional SpeechDetector
/// ANE VAD attachment (specs/voice-input.md, specs/voice-conversation.md).
@available(macOS 26, *)
private struct AnalyzerPipelineSetup {
    typealias SegmentUpdate = (segment: String, isFinal: Bool, words: [VoiceWordTimestamp])

    let module: any SpeechModule
    let detector: SpeechDetector?
    let analyzer: SpeechAnalyzer
    let format: AVAudioFormat?
    let streamUpdates: @Sendable () -> AsyncThrowingStream<SegmentUpdate, Error>
    let usedSpeechTranscriber: Bool
    let usedSpeechDetector: Bool

    static func installedInSpeechTranscriber(_ locale: Locale) async -> Bool {
        guard SpeechTranscriber.isAvailable else { return false }
        let tag = bcp47(locale)
        return await SpeechTranscriber.installedLocales.contains { bcp47($0) == tag }
    }

    static func installedInDictationTranscriber(_ locale: Locale) async -> Bool {
        let tag = bcp47(locale)
        return await DictationTranscriber.installedLocales.contains { bcp47($0) == tag }
    }

    private static func makeStream<R>(
        results sequence: some AsyncSequence<R, any Error> & Sendable,
        extract: @escaping @Sendable (R) -> (text: AttributedString, isFinal: Bool),
        stripsPunctuation: Bool,
        includeWords: Bool
    ) -> AsyncThrowingStream<SegmentUpdate, Error> where R: Sendable {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    for try await item in sequence {
                        let parsed = extract(item)
                        var text = String(parsed.text.characters)
                        if stripsPunctuation { text = stripSpeechTranscriberPunctuation(text) }
                        let words = includeWords ? transcriptWordTimestamps(from: parsed.text) : []
                        continuation.yield((segment: text, isFinal: parsed.isFinal, words: words))
                    }
                    continuation.finish()
                } catch is CancellationError {
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private static func selectTranscriber(
        locale: Locale,
        punctuation: Bool,
        includeWords: Bool
    ) async -> (module: any SpeechModule, stream: @Sendable () -> AsyncThrowingStream<SegmentUpdate, Error>, isSpeechTranscriber: Bool) {
        let stInstalled = await installedInSpeechTranscriber(locale)
        let dtInstalled = await installedInDictationTranscriber(locale)
        // Prefer SpeechTranscriber when installed (supports all 9 EN locales natively and fast/volatile results).
        // If punctuation is explicitly off and DictationTranscriber is installed, use DictationTranscriber's clean
        // unpunctuated mode; otherwise strip automatic SpeechTranscriber punctuation cleanly.
        let useSpeechTranscriber = stInstalled && (punctuation || !dtInstalled)
        if useSpeechTranscriber {
            let st = SpeechTranscriber(
                locale: locale,
                transcriptionOptions: [.etiquetteReplacements],
                reportingOptions: [.volatileResults, .fastResults],
                attributeOptions: includeWords ? [.audioTimeRange] : []
            )
            let stripsPunct = !punctuation
            return (
                module: st,
                stream: {
                    makeStream(
                        results: st.results,
                        extract: { (text: $0.text, isFinal: $0.isFinal) },
                        stripsPunctuation: stripsPunct,
                        includeWords: includeWords
                    )
                },
                isSpeechTranscriber: true
            )
        }
        let dt = DictationTranscriber(
            locale: locale,
            contentHints: [],
            transcriptionOptions: punctuation ? [.punctuation] : [],
            reportingOptions: [.volatileResults],
            attributeOptions: includeWords ? [.audioTimeRange] : []
        )
        return (
            module: dt,
            stream: {
                makeStream(
                    results: dt.results,
                    extract: { (text: $0.text, isFinal: $0.isFinal) },
                    stripsPunctuation: false,
                    includeWords: includeWords
                )
            },
            isSpeechTranscriber: false
        )
    }

    static func start(
        locale: Locale,
        punctuation: Bool,
        contextualStrings: [String],
        includeWords: Bool,
        attachDetector: Bool,
        inputSequence: AsyncStream<AnalyzerInput>
    ) async throws -> AnalyzerPipelineSetup {
        let selection = await selectTranscriber(locale: locale, punctuation: punctuation, includeWords: includeWords)
        let context = AnalysisContext()
        if !contextualStrings.isEmpty { context.contextualStrings[.general] = contextualStrings }

        if attachDetector {
            let detector = SpeechDetector(detectionOptions: .init(sensitivityLevel: .medium), reportResults: true)
            if let combinedFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [selection.module, detector]),
               combinedFormat.sampleRate > 0, combinedFormat.channelCount > 0 {
                let analyzer = SpeechAnalyzer(modules: [selection.module, detector])
                try? await analyzer.setContext(context)
                do {
                    try await analyzer.prepareToAnalyze(in: combinedFormat)
                    try await analyzer.start(inputSequence: inputSequence)
                    return AnalyzerPipelineSetup(
                        module: selection.module,
                        detector: detector,
                        analyzer: analyzer,
                        format: combinedFormat,
                        streamUpdates: selection.stream,
                        usedSpeechTranscriber: selection.isSpeechTranscriber,
                        usedSpeechDetector: true
                    )
                } catch {
                    diagnostic("SpeechDetector startup fallback (\(error.localizedDescription)); retrying transcriber without ANE VAD module")
                    await analyzer.cancelAndFinishNow()
                }
            }
        }

        // Fallback without SpeechDetector (rebuilds a fresh transcriber + analyzer in case the aborted start consumed the first).
        let fallbackSelection = attachDetector
            ? await selectTranscriber(locale: locale, punctuation: punctuation, includeWords: includeWords)
            : selection
        let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [fallbackSelection.module])
        let analyzer = SpeechAnalyzer(modules: [fallbackSelection.module])
        try? await analyzer.setContext(context)
        try await analyzer.prepareToAnalyze(in: format)
        try await analyzer.start(inputSequence: inputSequence)
        return AnalyzerPipelineSetup(
            module: fallbackSelection.module,
            detector: nil,
            analyzer: analyzer,
            format: format,
            streamUpdates: fallbackSelection.stream,
            usedSpeechTranscriber: fallbackSelection.isSpeechTranscriber,
            usedSpeechDetector: false
        )
    }

    static func startDetectorTask(session: String, detector: SpeechDetector?) -> Task<Void, Never>? {
        guard let detector else { return nil }
        return Task {
            var lastSpeaking: Bool?
            do {
                for try await result in detector.results {
                    let speaking = result.speechDetected
                    guard lastSpeaking != speaking else { continue }
                    lastSpeaking = speaking
                    let timeSeconds = speaking ? result.range.start.seconds : result.range.end.seconds
                    let atMs = timeSeconds.isFinite && timeSeconds >= 0 ? timeSeconds * 1000.0 : 0
                    output.line(activityEventLine(session: session, speaking: speaking, source: "speechDetector", atMs: atMs))
                }
            } catch is CancellationError {
                return
            } catch {
                diagnostic("SpeechDetector stream ended (\(error.localizedDescription))")
            }
        }
    }
}

@available(macOS 26, *)
final class AnalyzerSession: SessionBase, DictationSession {
    private let locale: Locale
    private let punctuation: Bool
    private let source: AudioSource
    private let contextualStrings: [String]
    private var analyzer: SpeechAnalyzer?
    private var continuation: AsyncStream<AnalyzerInput>.Continuation?
    private var resultsTask: Task<Void, Never>?
    private var detectorTask: Task<Void, Never>?

    init(id: String, locale: Locale, punctuation: Bool, contextualStrings: [String], source: AudioSource) {
        self.locale = locale
        self.punctuation = punctuation
        self.contextualStrings = contextualStrings
        self.source = source
        super.init(id: id)
    }

    func begin() async throws {
        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
        self.continuation = continuation
        let setup: AnalyzerPipelineSetup
        do {
            setup = try await AnalyzerPipelineSetup.start(
                locale: locale,
                punctuation: punctuation,
                contextualStrings: contextualStrings,
                includeWords: true,
                attachDetector: true,
                inputSequence: stream
            )
        } catch {
            continuation.finish()
            throw VoiceHelperError(code: "recognition_failed", message: "Speech recognition could not start: \(error.localizedDescription)")
        }
        self.analyzer = setup.analyzer
        self.detectorTask = AnalyzerPipelineSetup.startDetectorTask(session: id, detector: setup.detector)
        resultsTask = Task { [weak self] in
            do {
                for try await item in setup.streamUpdates() {
                    self?.update { $0.apply(segment: item.segment, isFinal: item.isFinal, wordTimestamps: item.words) }
                }
            } catch is CancellationError {
                return
            } catch {
                self?.fail(VoiceHelperError(code: "recognition_failed", message: "Speech recognition failed: \(error.localizedDescription)"))
            }
        }
        // A lost microphone ends the session with an error; the partial text is not delivered.
        source.onLost = { [weak self] error in self?.fail(error) }
        do {
            try source.start(format: setup.format) { buffer in
                continuation.yield(AnalyzerInput(buffer: buffer))
            }
        } catch {
            await cancelAnalysis()
            throw error
        }
    }

    private func cancelAnalysis() async {
        source.stop()
        continuation?.finish()
        detectorTask?.cancel()
        await analyzer?.cancelAndFinishNow()
        resultsTask?.cancel()
    }

    private func fail(_ error: VoiceHelperError) {
        Task {
            await cancelAnalysis()
            finish(reason: "error", error: error)
        }
    }

    func stop() async -> String {
        source.stop()
        continuation?.finish()
        do {
            try await analyzer?.finalizeAndFinishThroughEndOfInput()
        } catch {
            diagnostic("finalize failed: \(error.localizedDescription)")
        }
        detectorTask?.cancel()
        await resultsTask?.value
        finish(reason: "stopped")
        return text
    }

    func cancel() async {
        await cancelAnalysis()
        finish(reason: "cancelled")
    }
}

/// Record mode (specs/voice-input.md, "Transcription engine"): captures 16 kHz mono PCM in memory,
/// recognizes nothing, and hands the recording to Main in its `ended` event. Main sends it to the
/// Orvlet Engine for transcription.
final class RecordingSession: DictationSession, @unchecked Sendable {
    let id: String
    private let source: AudioSource
    private let lock = NSLock()
    private var pcm = Data()
    private var ended = false
    var onFinished: ((String) -> Void)?

    init(id: String, source: AudioSource) {
        self.id = id
        self.source = source
    }

    func begin() throws {
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: Double(voiceRecordingSampleRate),
            channels: 1,
            interleaved: false
        ) else {
            throw VoiceHelperError(code: "audio_input_failed", message: "The recording format is not available.")
        }
        // A lost microphone ends the recording with an error and without the audio captured so far.
        source.onLost = { [weak self] error in self?.finish(reason: "error", error: error) }
        try source.start(format: format) { [weak self] buffer in
            guard let self, let channel = buffer.floatChannelData?[0] else { return }
            let bytes = pcm16(fromFloats: UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)))
            self.lock.lock()
            if !self.ended, self.pcm.count + bytes.count <= voiceRecordingMaxBytes { self.pcm.append(bytes) }
            self.lock.unlock()
        }
    }

    /// Emits `ended` once, with the recording unless it was cancelled or failed.
    private func finish(reason: String, error: VoiceHelperError? = nil) {
        lock.lock()
        if ended {
            lock.unlock()
            return
        }
        ended = true
        let recording = pcm
        pcm = Data()
        lock.unlock()
        let audio = reason == "cancelled" || reason == "error" ? nil : wavFile(pcm16: recording)
        output.line(endedEventLine(session: id, reason: reason, text: "", error: error, audio: audio))
        onFinished?(id)
    }

    func stop() async -> String {
        source.stop()
        finish(reason: "stopped")
        return ""
    }

    func stopForTimeLimit() {
        source.stop()
        finish(reason: "timeLimit")
    }

    func cancel() async {
        source.stop()
        finish(reason: "cancelled")
    }
}

/// macOS 14-25: SFSpeechRecognizer, strictly on device.
final class LegacySession: SessionBase, DictationSession, @unchecked Sendable {
    private let recognizer: SFSpeechRecognizer
    private let request = SFSpeechAudioBufferRecognitionRequest()
    private let source: AudioSource
    private var task: SFSpeechRecognitionTask?
    private var finalWaiter: CheckedContinuation<Void, Never>?
    private let waiterLock = NSLock()
    private var receivedFinal = false

    init(id: String, recognizer: SFSpeechRecognizer, punctuation: Bool, contextualStrings: [String], source: AudioSource) {
        self.recognizer = recognizer
        self.source = source
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.addsPunctuation = punctuation
        request.contextualStrings = contextualStrings
        super.init(id: id)
    }

    func begin() throws {
        task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            guard let self else { return }
            if let result {
                let text = result.bestTranscription.formattedString
                let wordTimestamps = transcriptWordTimestamps(from: result.bestTranscription.segments)
                self.update {
                    $0.replaceAll(text, wordTimestamps: wordTimestamps)
                }
                if result.isFinal { self.resolveFinal() }
            }
            if let error, result?.isFinal != true {
                self.resolveFinal()
                self.source.stop()
                self.finish(reason: "error", error: VoiceHelperError(code: "recognition_failed", message: "Speech recognition failed: \(error.localizedDescription)"))
            }
        }
        let request = self.request
        // A lost microphone ends the session with an error; the partial text is not delivered.
        source.onLost = { [weak self] error in
            guard let self else { return }
            self.task?.cancel()
            self.resolveFinal()
            self.finish(reason: "error", error: error)
        }
        do {
            try source.start(format: nil) { buffer in request.append(buffer) }
        } catch {
            task?.cancel()
            throw error
        }
    }

    private func resolveFinal() {
        waiterLock.lock()
        receivedFinal = true
        let waiter = finalWaiter
        finalWaiter = nil
        waiterLock.unlock()
        waiter?.resume()
    }

    func stop() async -> String {
        source.stop()
        request.endAudio()
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            waiterLock.lock()
            if receivedFinal {
                waiterLock.unlock()
                continuation.resume()
                return
            }
            finalWaiter = continuation
            waiterLock.unlock()
            DispatchQueue.global().asyncAfter(deadline: .now() + 5) { [weak self] in self?.resolveFinal() }
        }
        finish(reason: "stopped")
        return text
    }

    func cancel() async {
        source.stop()
        task?.cancel()
        resolveFinal()
        finish(reason: "cancelled")
    }
}

// MARK: - Conversation sessions (specs/voice-conversation.md)

/// Recognizes a conversation's utterances on device. `commit` ends the current utterance and returns
/// its text; transcript events carry the text since the last commit.
protocol ConversationRecognizer: AnyObject {
    /// The audio format the recognizer wants; nil means the source's own format.
    var format: AVAudioFormat? { get }
    var onFailure: ((VoiceHelperError) -> Void)? { get set }
    func append(_ buffer: AVAudioPCMBuffer)
    func commit() async -> String
    func cancel() async
}

/// macOS 26 and later: one SpeechAnalyzer for the whole conversation; a commit finalizes the audio
/// received so far and hands over the finalized text.
@available(macOS 26, *)
final class AnalyzerConversationRecognizer: ConversationRecognizer, @unchecked Sendable {
    let format: AVAudioFormat?
    var onFailure: ((VoiceHelperError) -> Void)?
    private let session: String
    private let analyzer: SpeechAnalyzer
    private let continuation: AsyncStream<AnalyzerInput>.Continuation
    private var resultsTask: Task<Void, Never>?
    private var detectorTask: Task<Void, Never>?
    private let lock = NSLock()
    private var assembler = TranscriptAssembler()

    private init(session: String, format: AVAudioFormat?, analyzer: SpeechAnalyzer, continuation: AsyncStream<AnalyzerInput>.Continuation) {
        self.session = session
        self.format = format
        self.analyzer = analyzer
        self.continuation = continuation
    }

    static func create(session: String, locale: Locale, punctuation: Bool, contextualStrings: [String]) async throws -> AnalyzerConversationRecognizer {
        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
        let setup: AnalyzerPipelineSetup
        do {
            setup = try await AnalyzerPipelineSetup.start(
                locale: locale,
                punctuation: punctuation,
                contextualStrings: contextualStrings,
                includeWords: false,
                attachDetector: true,
                inputSequence: stream
            )
        } catch {
            continuation.finish()
            throw VoiceHelperError(code: "recognition_failed", message: "Speech recognition could not start: \(error.localizedDescription)")
        }
        let recognizer = AnalyzerConversationRecognizer(session: session, format: setup.format, analyzer: setup.analyzer, continuation: continuation)
        recognizer.detectorTask = AnalyzerPipelineSetup.startDetectorTask(session: session, detector: setup.detector)
        recognizer.resultsTask = Task { [weak recognizer] in
            do {
                for try await item in setup.streamUpdates() {
                    recognizer?.apply(segment: item.segment, isFinal: item.isFinal)
                }
            } catch is CancellationError {
                return
            } catch {
                recognizer?.onFailure?(VoiceHelperError(code: "recognition_failed", message: "Speech recognition failed: \(error.localizedDescription)"))
            }
        }
        return recognizer
    }

    private func apply(segment: String, isFinal: Bool) {
        lock.lock()
        assembler.apply(segment: segment, isFinal: isFinal)
        let text = assembler.text
        lock.unlock()
        output.line(transcriptEventLine(session: session, text: text, final: false))
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        continuation.yield(AnalyzerInput(buffer: buffer))
    }

    func commit() async -> String {
        do {
            try await analyzer.finalize(through: nil)
        } catch {
            diagnostic("conversation finalize failed: \(error.localizedDescription)")
        }
        // The finalized results arrive through `results`; wait for them briefly.
        for _ in 0..<20 {
            let pending = lock.withLock { !assembler.volatile.isEmpty }
            if !pending { break }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        let (text, rest) = lock.withLock {
            let taken = assembler.volatile.isEmpty || !assembler.finalized.isEmpty ? assembler.takeFinalized() : assembler.takeAll()
            return (taken, assembler.text)
        }
        output.line(transcriptEventLine(session: session, text: rest, final: false))
        return text
    }

    func cancel() async {
        continuation.finish()
        detectorTask?.cancel()
        await analyzer.cancelAndFinishNow()
        resultsTask?.cancel()
    }
}

/// macOS 14-25: SFSpeechRecognizer on device. A commit ends the current request and starts the next
/// one on the same capture, so each utterance is its own request.
final class LegacyConversationRecognizer: ConversationRecognizer, @unchecked Sendable {
    let format: AVAudioFormat? = nil
    var onFailure: ((VoiceHelperError) -> Void)?

    private final class Utterance: @unchecked Sendable {
        let request: SFSpeechAudioBufferRecognitionRequest
        var task: SFSpeechRecognitionTask?
        var text = ""
        var finished = false
        var waiter: CheckedContinuation<Void, Never>?

        init(request: SFSpeechAudioBufferRecognitionRequest) {
            self.request = request
        }
    }

    private let session: String
    private let recognizer: SFSpeechRecognizer
    private let punctuation: Bool
    private let contextualStrings: [String]
    private let lock = NSLock()
    private var current: Utterance?
    private var cancelled = false

    init(session: String, recognizer: SFSpeechRecognizer, punctuation: Bool, contextualStrings: [String]) {
        self.session = session
        self.recognizer = recognizer
        self.punctuation = punctuation
        self.contextualStrings = contextualStrings
        current = makeUtterance()
    }

    private func makeUtterance() -> Utterance {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.addsPunctuation = punctuation
        request.contextualStrings = contextualStrings
        let utterance = Utterance(request: request)
        utterance.task = recognizer.recognitionTask(with: request) { [weak self, weak utterance] result, error in
            guard let self, let utterance else { return }
            if let result {
                self.lock.lock()
                utterance.text = result.bestTranscription.formattedString
                let isCurrent = self.current === utterance
                self.lock.unlock()
                if isCurrent {
                    output.line(transcriptEventLine(session: self.session, text: utterance.text, final: false))
                }
                if result.isFinal { self.resolve(utterance) }
            }
            if error != nil, result?.isFinal != true {
                self.resolve(utterance)
                // A request that ends on its own (for example a long silence) is replaced by a new one.
                self.lock.lock()
                let restart = self.current === utterance && !self.cancelled
                if restart { self.current = self.makeUtterance() }
                self.lock.unlock()
                if restart { diagnostic("conversation request ended; started a new one") }
            }
        }
        return utterance
    }

    private func resolve(_ utterance: Utterance) {
        lock.lock()
        utterance.finished = true
        let waiter = utterance.waiter
        utterance.waiter = nil
        lock.unlock()
        waiter?.resume()
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let request = current?.request
        lock.unlock()
        request?.append(buffer)
    }

    /// Swaps in a new utterance and returns the one that ends, or nil after cancel.
    private func beginNextUtterance() -> Utterance? {
        lock.lock()
        defer { lock.unlock() }
        guard let ending = current, !cancelled else { return nil }
        current = makeUtterance()
        return ending
    }

    /// Resumes at once when the utterance already finished, else when it does (or after 2 s).
    private func waitForFinal(_ utterance: Utterance, _ continuation: CheckedContinuation<Void, Never>) {
        lock.lock()
        if utterance.finished {
            lock.unlock()
            continuation.resume()
            return
        }
        utterance.waiter = continuation
        lock.unlock()
        DispatchQueue.global().asyncAfter(deadline: .now() + 2) { [weak self] in self?.resolve(utterance) }
    }

    func commit() async -> String {
        guard let ending = beginNextUtterance() else { return "" }
        ending.request.endAudio()
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            waitForFinal(ending, continuation)
        }
        let text = lock.withLock { ending.text }
        output.line(transcriptEventLine(session: session, text: "", final: false))
        return text
    }

    func cancel() async {
        let utterance: Utterance? = lock.withLock {
            cancelled = true
            let utterance = current
            current = nil
            return utterance
        }
        utterance?.task?.cancel()
        if let utterance { resolve(utterance) }
    }
}

/// A conversation (specs/voice-conversation.md): continuous capture with level events, and either an
/// on-device recognizer or, for Orvlet Engine transcription, a recording of each utterance. It runs
/// until stopped; Main decides when an utterance ends and calls `commit`.
final class ConversationSession: DictationSession, @unchecked Sendable {
    let id: String
    private let source: AudioSource
    private let recognizer: ConversationRecognizer?
    /// Protocol 4: PCM goes to Main as `audio` events instead of being kept for `commit`.
    private let streams: Bool
    private let lock = NSLock()
    private var meter = LevelAccumulator()
    private var pcm = Data()
    private var ended = false
    var onFinished: ((String) -> Void)?

    init(id: String, source: AudioSource, recognizer: ConversationRecognizer?, streams: Bool = false) {
        self.id = id
        self.source = source
        self.recognizer = recognizer
        self.streams = streams && recognizer == nil
    }

    func begin() throws {
        let format: AVAudioFormat?
        if let recognizer {
            format = recognizer.format
            recognizer.onFailure = { [weak self] error in
                guard let self else { return }
                self.source.stop()
                Task { await self.recognizer?.cancel() }
                self.finish(reason: "error", error: error)
            }
        } else {
            guard let recordFormat = AVAudioFormat(
                commonFormat: .pcmFormatFloat32,
                sampleRate: Double(voiceRecordingSampleRate),
                channels: 1,
                interleaved: false
            ) else {
                throw VoiceHelperError(code: "audio_input_failed", message: "The recording format is not available.")
            }
            format = recordFormat
        }
        // A lost microphone ends the conversation with an error.
        source.onLost = { [weak self] error in
            guard let self else { return }
            Task { await self.recognizer?.cancel() }
            self.finish(reason: "error", error: error)
        }
        try source.start(format: format) { [weak self] buffer in self?.receive(buffer) }
    }

    private func receive(_ buffer: AVAudioPCMBuffer) {
        let frames = Int(buffer.frameLength)
        var sum = 0.0
        if let floats = buffer.floatChannelData?[0] {
            sum = sumOfSquares(floats: UnsafeBufferPointer(start: floats, count: frames))
        } else if let ints = buffer.int16ChannelData?[0] {
            sum = sumOfSquares(int16: UnsafeBufferPointer(start: ints, count: frames))
        }
        lock.lock()
        if ended {
            lock.unlock()
            return
        }
        let levels = meter.add(sumOfSquares: sum, sampleCount: frames, sampleRate: buffer.format.sampleRate)
        var chunks: [Data] = []
        if recognizer == nil, let floats = buffer.floatChannelData?[0] {
            if streams {
                for start in stride(from: 0, to: frames, by: voiceAudioEventMaxSamples) {
                    let count = min(voiceAudioEventMaxSamples, frames - start)
                    chunks.append(pcm16(fromFloats: UnsafeBufferPointer(start: floats + start, count: count)))
                }
            } else {
                appendBounded(&pcm, pcm16(fromFloats: UnsafeBufferPointer(start: floats, count: frames)), limit: voiceConversationMaxUtteranceBytes)
            }
        }
        lock.unlock()
        for chunk in chunks where !chunk.isEmpty { output.line(audioEventLine(session: id, pcm: chunk)) }
        for level in levels { output.line(levelEventLine(session: id, db: level)) }
        recognizer?.append(buffer)
    }

    /// Ends the current utterance: its text (recognizing) or its recording (recording).
    func commit() async -> (text: String, audio: Data?) {
        if let recognizer { return (await recognizer.commit(), nil) }
        let recording: Data = lock.withLock {
            let taken = pcm
            pcm = Data()
            return taken
        }
        return ("", wavFile(pcm16: recording))
    }

    private func finish(reason: String, error: VoiceHelperError? = nil) {
        lock.lock()
        if ended {
            lock.unlock()
            return
        }
        ended = true
        pcm = Data()
        lock.unlock()
        output.line(endedEventLine(session: id, reason: reason, text: "", error: error))
        onFinished?(id)
    }

    func stop() async -> String {
        source.stop()
        await recognizer?.cancel()
        finish(reason: "stopped")
        return ""
    }

    func cancel() async {
        source.stop()
        await recognizer?.cancel()
        finish(reason: "cancelled")
    }
}

// MARK: - Service

actor VoiceService {
    private let testAudioAllowed: Bool
    private let voiceProcessingDefault: Bool
    private var meeting: MeetingCapture?
    private var session: DictationSession?
    private var timeLimitTask: Task<Void, Never>?

    init(testAudioAllowed: Bool, voiceProcessingDefault: Bool = false) {
        self.testAudioAllowed = testAudioAllowed
        self.voiceProcessingDefault = voiceProcessingDefault
    }

    var engineName: String { useAnalyzerEngine() ? "speechAnalyzer" : "sfSpeech" }

    func handle(_ request: VoiceRequest) async throws -> [String: Any] {
        switch request.method {
        case "meetingStart":
            guard meeting == nil, session == nil else { throw VoiceHelperError.invalidRequest("Audio capture is already running.") }
            guard let id = request.params["captureId"] as? String, UUID(uuidString: id) != nil else { throw VoiceHelperError.invalidRequest("Invalid meeting capture.") }
            let testFile = request.params["testAudioFile"] as? String
            if testAudioAllowed && testFile == nil { throw VoiceHelperError.testAudioOnly("recording a meeting") }
            if !testAudioAllowed && testFile != nil { throw VoiceHelperError.invalidRequest("Test audio is unavailable.") }
            let systemAudio = request.params["includeSystemAudio"] as? Bool ?? false
            if testAudioAllowed && systemAudio { throw VoiceHelperError.testAudioOnly("capturing Mac audio") }
            if !testAudioAllowed && microphoneStatus() != "granted" { throw VoiceHelperError.microphoneMissing }
            let source: AudioSource
            if let testFile { source = FileSource(path: testFile) }
            else {
                let requested = try inputDeviceParam(request.params)
                let devices = requested == nil ? [] : listInputDevices()
                let chosen = resolveInputDevice(requested, among: devices.map(\.device))
                if requested != nil && chosen == nil { throw VoiceHelperError.invalidRequest("The selected microphone is disconnected. Choose another microphone in Voice settings.") }
                source = MicrophoneSource(deviceID: chosen.flatMap { device in devices.first { $0.device == device }?.objectID })
            }
            let capture = MeetingCapture(id: id, microphone: source)
            meeting = capture
            do { try await capture.begin(systemAudio: systemAudio) }
            catch { meeting = nil; throw error }
            return ["captureId": id]
        case "meetingRead", "meetingStop":
            guard let capture = meeting, capture.id == request.params["captureId"] as? String else { throw VoiceHelperError.invalidRequest("This meeting is no longer recording.") }
            if request.method == "meetingStop" { await capture.stop(reason: request.params["reason"] as? String ?? "") }
            let result = capture.read()
            if result["active"] as? Bool == false { meeting = nil }
            return result
        case "ping":
            return ["pong": true]
        case "status":
            return await status(language: try language(request.params))
        case "languages":
            return ["languages": await languages()]
        case "requestPermission":
            // A test-audio helper never shows a macOS prompt.
            if testAudioAllowed { throw VoiceHelperError.testAudioOnly("requesting a permission") }
            return try await requestPermission(kind: stringParam(request.params, "kind"))
        case "installLanguage":
            // Nor does it download a speech model.
            if testAudioAllowed { throw VoiceHelperError.testAudioOnly("installing a language") }
            return try await installLanguage(try language(request.params))
        case "inputDevices":
            // Nor does it look at the Mac's audio devices.
            if testAudioAllowed { throw VoiceHelperError.testAudioOnly("listing microphones") }
            return inputDevicesResult(listInputDevices().map(\.device))
        case "start":
            return try await start(request.params)
        case "stop":
            return try await stop(request.params)
        case "cancel":
            return try await cancel(request.params)
        case "commit":
            return try await commit(request.params)
        default:
            throw VoiceHelperError.unknownMethod(request.method)
        }
    }

    private func language(_ params: [String: Any]) throws -> String {
        guard let tag = normalizeLanguageTag(params["language"] as? String) else {
            throw VoiceHelperError.invalidRequest("Invalid language tag.")
        }
        return tag
    }

    /// A test-audio helper never reads the microphone permission: a file needs none.
    private func microphoneStatus() -> String {
        if testAudioAllowed { return "notRequired" }
        return microphonePermissionName(rawValue: AVCaptureDevice.authorizationStatus(for: .audio).rawValue)
    }

    private func speechStatus() -> String {
        useAnalyzerEngine() ? "notRequired" : speechPermissionName(rawValue: SFSpeechRecognizer.authorizationStatus().rawValue)
    }

    /// `installed`, `downloadable` or `unsupported`, with the resolved locale when there is one.
    private func availability(_ tag: String) async -> (availability: String, resolved: Locale?) {
        let requested = locale(for: tag)
        if #available(macOS 26, *) {
            let stResolved = SpeechTranscriber.isAvailable ? await SpeechTranscriber.supportedLocale(equivalentTo: requested) : nil
            let dtResolved = await DictationTranscriber.supportedLocale(equivalentTo: requested)
            if let stResolved, await AnalyzerPipelineSetup.installedInSpeechTranscriber(stResolved) {
                return ("installed", stResolved)
            }
            if let dtResolved, await AnalyzerPipelineSetup.installedInDictationTranscriber(dtResolved) {
                return ("installed", dtResolved)
            }
            if let supported = stResolved ?? dtResolved {
                return ("downloadable", supported)
            }
            return ("unsupported", nil)
        }
        guard let recognizer = SFSpeechRecognizer(locale: requested) else { return ("unsupported", nil) }
        return (recognizer.supportsOnDeviceRecognition ? "installed" : "unsupported", recognizer.locale)
    }

    private func status(language tag: String) async -> [String: Any] {
        let (availability, resolved) = await availability(tag)
        var languageInfo: [String: Any] = ["requested": tag, "availability": availability]
        if let resolved { languageInfo["resolved"] = bcp47(resolved) }
        return [
            "engine": engineName,
            "microphone": microphoneStatus(),
            "speechRecognition": speechStatus(),
            "language": languageInfo,
            "punctuationSupported": true,
            "active": session != nil,
        ]
    }

    private func languages() async -> [[String: Any]] {
        var entries: [String: Bool] = [:]
        if #available(macOS 26, *) {
            for locale in await DictationTranscriber.supportedLocales { entries[bcp47(locale)] = false }
            for locale in await SpeechTranscriber.supportedLocales { entries[bcp47(locale)] = false }
            for locale in await DictationTranscriber.installedLocales { entries[bcp47(locale)] = true }
            if SpeechTranscriber.isAvailable {
                for locale in await SpeechTranscriber.installedLocales { entries[bcp47(locale)] = true }
            }
        } else {
            for locale in SFSpeechRecognizer.supportedLocales() {
                if SFSpeechRecognizer(locale: locale)?.supportsOnDeviceRecognition == true {
                    entries[bcp47(locale)] = true
                }
            }
        }
        return entries
            .sorted { $0.value != $1.value ? $0.value : $0.key < $1.key }
            .map { ["id": $0.key, "installed": $0.value] }
    }

    private func requestPermission(kind: String?) async throws -> [String: Any] {
        switch kind {
        case "microphone":
            if microphoneStatus() == "notDetermined" {
                _ = await AVCaptureDevice.requestAccess(for: .audio)
            }
            return ["status": microphoneStatus()]
        case "speechRecognition":
            if useAnalyzerEngine() { return ["status": "notRequired"] }
            if speechStatus() == "notDetermined" {
                await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                    SFSpeechRecognizer.requestAuthorization { _ in continuation.resume() }
                }
            }
            return ["status": speechStatus()]
        default:
            throw VoiceHelperError.invalidRequest("Unknown permission kind.")
        }
    }

    private func installLanguage(_ tag: String) async throws -> [String: Any] {
        guard #available(macOS 26, *) else {
            throw VoiceHelperError(
                code: "language_unavailable",
                message: "On this macOS version, add dictation languages in System Settings > Keyboard > Dictation."
            )
        }
        let (current, resolved) = await availability(tag)
        guard let resolved, current != "unsupported" else { throw VoiceHelperError.languageUnavailable(tag) }
        if current == "installed" { return ["availability": "installed"] }
        let supportsSpeechTranscriber: Bool
        if SpeechTranscriber.isAvailable {
            supportsSpeechTranscriber = (await SpeechTranscriber.supportedLocale(equivalentTo: resolved)) != nil
        } else {
            supportsSpeechTranscriber = false
        }
        let module: any SpeechModule = supportsSpeechTranscriber
            ? SpeechTranscriber(locale: resolved, preset: .progressiveTranscription)
            : DictationTranscriber(locale: resolved, preset: .progressiveShortDictation)
        do {
            _ = try? await AssetInventory.reserve(locale: resolved)
            if let installation = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
                try await installation.downloadAndInstall()
            }
        } catch {
            throw VoiceHelperError(code: "recognition_failed", message: "The speech model could not be installed: \(error.localizedDescription)")
        }
        return ["availability": await availability(tag).availability]
    }

    private func sessionId(_ params: [String: Any]) throws -> String {
        guard let id = stringParam(params, "session"), isValidSessionId(id) else {
            throw VoiceHelperError.invalidRequest("Invalid session id.")
        }
        return id
    }

    private func start(_ params: [String: Any]) async throws -> [String: Any] {
        let id = try sessionId(params)
        guard session == nil, meeting == nil else { throw VoiceHelperError.busy }
        let tag = try language(params)
        let punctuation = boolParam(params, "punctuation", default: true)
        let vocabulary = try vocabularyParam(params)
        let requestedDevice = try inputDeviceParam(params)
        let voiceProcessingRequested = try voiceProcessingParam(params, defaultValue: voiceProcessingDefault)
        let audioFile = stringParam(params, "audioFile")
        if audioFile != nil && !testAudioAllowed {
            throw VoiceHelperError.invalidRequest("Test audio is not allowed.")
        }
        // A test-audio helper is hermetic: it never opens the microphone, whatever it is asked.
        if audioFile == nil && testAudioAllowed { throw VoiceHelperError.testAudioOnly("the microphone") }
        // Only a test audio file can simulate a lost microphone (protocol 5).
        let testLossAfter = try testDeviceLossParam(params, testAudio: testAudioAllowed && audioFile != nil)
        // Never start the audio engine without granted access: that would show the macOS prompt.
        if audioFile == nil && microphoneStatus() != "granted" { throw VoiceHelperError.microphoneMissing }
        let source: AudioSource
        let input: String
        let micSource: MicrophoneSource?
        if let audioFile {
            source = FileSource(path: audioFile, lossAfter: testLossAfter)
            input = "testAudio"
            micSource = nil
        } else {
            // The chosen microphone when it is connected, else the system default input.
            let devices = requestedDevice == nil ? [] : listInputDevices()
            let chosen = resolveInputDevice(requestedDevice, among: devices.map(\.device))
            let objectID = chosen.flatMap { device in devices.first { $0.device == device }?.objectID }
            if requestedDevice != nil && chosen == nil { diagnostic("the selected microphone is not connected; using the default input") }
            let mic = MicrophoneSource(deviceID: objectID, voiceProcessingEnabled: voiceProcessingRequested)
            source = mic
            micSource = mic
            input = chosen?.id ?? "default"
        }
        let mode = try sessionMode(params)
        if mode == "conversation" {
            return try await startConversation(
                id: id, tag: tag, punctuation: punctuation, recognizes: conversationRecognizes(params),
                streams: try conversationStreams(params), vocabulary: vocabulary, source: source,
                micSource: micSource, input: input
            )
        }
        if mode == "record" {
            // The engine checks the language when it transcribes; recording needs no speech model.
            let recording = RecordingSession(id: id, source: source)
            recording.onFinished = { [weak self] finishedId in
                Task { await self?.sessionFinished(finishedId) }
            }
            try recording.begin()
            session = recording
            startTimeLimit(id)
            diagnostic("session \(id) recording (\(audioFile == nil ? "microphone" : "test audio"))")
            // The engine transcribes the recording; the dictionary is not used in record mode.
            return startResult(resolvedLanguage: tag == "system" ? bcp47(Locale.current) : tag, input: input, vocabularyTerms: 0, voiceProcessing: micSource?.voiceProcessingActive ?? false)
        }
        let strings = contextualStrings(base: [], vocabulary: vocabulary)
        let (availability, resolved) = await availability(tag)
        guard let resolved, availability != "unsupported" else { throw VoiceHelperError.languageUnavailable(tag) }

        let created: DictationSession
        if #available(macOS 26, *) {
            guard availability == "installed" else { throw VoiceHelperError.languageNotInstalled(bcp47(resolved)) }
            let analyzerSession = AnalyzerSession(id: id, locale: resolved, punctuation: punctuation, contextualStrings: strings, source: source)
            analyzerSession.onFinished = { [weak self] finishedId in
                Task { await self?.sessionFinished(finishedId) }
            }
            try await analyzerSession.begin()
            created = analyzerSession
        } else {
            if speechStatus() != "granted" { throw VoiceHelperError.speechMissing }
            guard let recognizer = SFSpeechRecognizer(locale: resolved), recognizer.supportsOnDeviceRecognition else {
                throw VoiceHelperError.languageUnavailable(bcp47(resolved))
            }
            let legacySession = LegacySession(id: id, recognizer: recognizer, punctuation: punctuation, contextualStrings: strings, source: source)
            legacySession.onFinished = { [weak self] finishedId in
                Task { await self?.sessionFinished(finishedId) }
            }
            try legacySession.begin()
            created = legacySession
        }
        session = created
        startTimeLimit(id)
        diagnostic("session \(id) started (\(engineName), \(audioFile == nil ? "microphone" : "test audio"), \(strings.count) dictionary terms)")
        return startResult(resolvedLanguage: bcp47(resolved), input: input, vocabularyTerms: strings.count, voiceProcessing: micSource?.voiceProcessingActive ?? false)
    }

    /// Conversation mode (specs/voice-conversation.md). Recognizing needs the same on-device model and
    /// permissions as dictation; recording needs neither. There is no time limit.
    private func startConversation(
        id: String, tag: String, punctuation: Bool, recognizes: Bool, streams: Bool, vocabulary: [String], source: AudioSource,
        micSource: MicrophoneSource?, input: String
    ) async throws -> [String: Any] {
        var recognizer: ConversationRecognizer?
        var resolvedTag = tag == "system" ? bcp47(Locale.current) : tag
        let strings = contextualStrings(base: voiceContextualStrings, vocabulary: vocabulary)
        if recognizes {
            let (availability, resolved) = await availability(tag)
            guard let resolved, availability != "unsupported" else { throw VoiceHelperError.languageUnavailable(tag) }
            if #available(macOS 26, *) {
                guard availability == "installed" else { throw VoiceHelperError.languageNotInstalled(bcp47(resolved)) }
                recognizer = try await AnalyzerConversationRecognizer.create(
                    session: id, locale: resolved, punctuation: punctuation, contextualStrings: strings
                )
            } else {
                if speechStatus() != "granted" { throw VoiceHelperError.speechMissing }
                guard let speech = SFSpeechRecognizer(locale: resolved), speech.supportsOnDeviceRecognition else {
                    throw VoiceHelperError.languageUnavailable(bcp47(resolved))
                }
                recognizer = LegacyConversationRecognizer(
                    session: id, recognizer: speech, punctuation: punctuation, contextualStrings: strings
                )
            }
            resolvedTag = bcp47(resolved)
        }
        let conversation = ConversationSession(id: id, source: source, recognizer: recognizer, streams: streams)
        conversation.onFinished = { [weak self] finishedId in
            Task { await self?.sessionFinished(finishedId) }
        }
        do {
            try conversation.begin()
        } catch {
            await recognizer?.cancel()
            throw error
        }
        session = conversation
        diagnostic("session \(id) conversation (\(recognizes ? engineName : streams ? "streaming" : "recording"), \(input == "testAudio" ? "test audio" : "microphone"))")
        return startResult(
            resolvedLanguage: resolvedTag, input: input,
            vocabularyTerms: appliedVocabularyCount(vocabulary, recognizes: recognizes),
            voiceProcessing: micSource?.voiceProcessingActive ?? false
        )
    }

    private func commit(_ params: [String: Any]) async throws -> [String: Any] {
        let id = try sessionId(params)
        guard let current = session as? ConversationSession, current.id == id else { throw VoiceHelperError.noSession }
        let (text, audio) = await current.commit()
        return commitResult(text: text, audio: audio)
    }

    private func startTimeLimit(_ id: String) {
        timeLimitTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(voiceSessionTimeLimitSeconds * 1_000_000_000))
            if Task.isCancelled { return }
            await self?.stopForTimeLimit(id)
        }
    }

    private func sessionFinished(_ id: String) {
        guard session?.id == id else { return }
        session = nil
        timeLimitTask?.cancel()
        timeLimitTask = nil
        diagnostic("session \(id) ended")
    }

    private func stopForTimeLimit(_ id: String) async {
        guard let current = session, current.id == id else { return }
        if let recording = current as? RecordingSession {
            recording.stopForTimeLimit()
            sessionFinished(id)
            return
        }
        _ = await current.stop()
        sessionFinished(id)
    }

    private func stop(_ params: [String: Any]) async throws -> [String: Any] {
        let id = try sessionId(params)
        guard let current = session, current.id == id else { throw VoiceHelperError.noSession }
        let text = await current.stop()
        // Cleared here, not only from onFinished, so a `start` right after this reply is accepted.
        sessionFinished(id)
        return ["text": text]
    }

    private func cancel(_ params: [String: Any]) async throws -> [String: Any] {
        let id = try sessionId(params)
        guard let current = session, current.id == id else { throw VoiceHelperError.noSession }
        await current.cancel()
        sessionFinished(id)
        return [:]
    }
}

// MARK: - Main loop

let testAudioOnly = allowsTestAudio(CommandLine.arguments)
let voiceProcessingDefault = enablesVoiceProcessing(CommandLine.arguments)
let service = VoiceService(testAudioAllowed: testAudioOnly, voiceProcessingDefault: voiceProcessingDefault)

// `--exit-after <seconds>`: a hard lifetime, so a test run can never leave a helper behind.
switch exitAfterArgument(CommandLine.arguments) {
case .seconds(let lifetime):
    DispatchQueue.global().asyncAfter(deadline: .now() + lifetime) {
        diagnostic("exit-after limit of \(Int(lifetime)) s reached; exiting")
        exit(voiceExitAfterStatus)
    }
case .invalid:
    // A caller that asked for a lifetime must get one: refuse to run without it.
    diagnostic("--exit-after needs a number of seconds from 1 to 3600")
    exit(voiceInvalidArgumentsStatus)
case nil:
    break
}

let (requestLines, requestContinuation) = AsyncStream<String>.makeStream()

Thread.detachNewThread {
    while let line = readLine(strippingNewline: true) {
        requestContinuation.yield(line)
    }
    requestContinuation.finish()
}

Task {
    let os = ProcessInfo.processInfo.operatingSystemVersion
    output.line(readyLine(osVersion: "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)", engine: await service.engineName, testAudio: testAudioOnly))
    for await line in requestLines {
        if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
        let request: VoiceRequest
        do {
            request = try parseVoiceRequestLine(line)
        } catch let error as VoiceHelperError {
            output.line(errorLine(id: requestIdIfPresent(line), error: error))
            continue
        } catch {
            continue
        }
        // Model downloads can take minutes; they must not hold up stop and cancel.
        if request.method == "installLanguage" {
            Task {
                await respond(request)
            }
        } else {
            await respond(request)
        }
    }
    // stdin closed: Main is gone. Exiting ends any capture at once.
    exit(0)
}

func respond(_ request: VoiceRequest) async {
    do {
        output.line(responseLine(id: request.id, result: try await service.handle(request)))
    } catch let error as VoiceHelperError {
        output.line(errorLine(id: request.id, error: error))
    } catch {
        output.line(errorLine(id: request.id, error: VoiceHelperError(code: "internal", message: error.localizedDescription)))
    }
}

dispatchMain()
