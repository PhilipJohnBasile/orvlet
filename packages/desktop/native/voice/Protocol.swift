// Orvlet voice helper: wire protocol and pure logic.
//
// Nothing in this file touches AVFoundation or the Speech framework, so it can be unit tested on its
// own (protocol-tests.swift). The protocol is specified in specs/voice-input.md; keep them in step.
//
// Transport: Electron Main spawns the helper with piped stdio. Requests arrive on stdin, responses
// and session events leave on stdout, one JSON object per line. Diagnostics go to stderr and never
// contain transcripts. There is no socket, no network listener and no cloud recognition.

import Foundation

/// Bumped whenever a method, param, mode or event changes, so Main refuses a stale helper binary at
/// `ready` instead of failing (or hanging) on a request the old binary does not understand.
let voiceProtocolVersion = 6
let voiceHelperVersion = "6.0.0"
/// Longest transcript the helper reports for one session (characters).
let voiceMaxTranscriptCharacters = 20_000
/// Word intervals carried with one transcript event.
let voiceMaxWordTimestamps = 4_096
/// A session stops by itself after this long.
let voiceSessionTimeLimitSeconds: Double = 600
/// Command-line flag that allows `start` to read an audio file instead of the microphone. A helper
/// started with it is hermetic: it never opens the microphone, never lists or selects audio devices,
/// never shows a permission prompt and never downloads a speech model.
let voiceAllowTestAudioFlag = "--allow-test-audio"
/// Command-line flag that enables opt-in Core Audio hardware voice processing (AEC/beamforming)
/// by default on microphone sessions.
let voiceProcessingFlag = "--voice-processing"
/// Command-line flag `--exit-after <seconds>`: the helper exits by itself after that long (tests).
let voiceExitAfterFlag = "--exit-after"
/// Exit status of a helper that reached its `--exit-after` limit.
let voiceExitAfterStatus: Int32 = 3
/// Most dictionary terms given to the recognizer as contextual strings.
let voiceMaxVocabularyTerms = 100
/// Longest dictionary term (characters).
let voiceMaxVocabularyTermCharacters = 256

// MARK: - Errors

struct VoiceHelperError: Error, Equatable {
    let code: String
    let message: String

    static func invalidRequest(_ message: String) -> VoiceHelperError {
        VoiceHelperError(code: "invalid_request", message: message)
    }
    static func unknownMethod(_ method: String) -> VoiceHelperError {
        VoiceHelperError(code: "unknown_method", message: "Unknown method '\(method)'.")
    }
    static let busy = VoiceHelperError(code: "busy", message: "A dictation session is already running.")
    static let noSession = VoiceHelperError(code: "no_session", message: "No dictation session with that id is running.")
    static let microphoneMissing = VoiceHelperError(
        code: "microphone_permission_missing",
        message: "Orvlet does not have microphone access. Allow it in System Settings > Privacy & Security > Microphone."
    )
    static let speechMissing = VoiceHelperError(
        code: "speech_permission_missing",
        message: "Orvlet does not have speech recognition access. Allow it in System Settings > Privacy & Security > Speech Recognition."
    )
    static func languageUnavailable(_ language: String) -> VoiceHelperError {
        VoiceHelperError(
            code: "language_unavailable",
            message: "On-device dictation is not available for \(language) on this Mac."
        )
    }
    /// A `--allow-test-audio` helper refused something that would touch a real device or prompt.
    static func testAudioOnly(_ what: String) -> VoiceHelperError {
        VoiceHelperError(
            code: "invalid_request",
            message: "This voice helper runs with test audio only; \(what) is not available."
        )
    }
    static func languageNotInstalled(_ language: String) -> VoiceHelperError {
        VoiceHelperError(
            code: "language_not_installed",
            message: "The on-device speech model for \(language) is not installed. Download it in Settings > Voice."
        )
    }
    /// Protocol 5: the microphone in use went away (unplugged, or the input hardware changed under a
    /// running capture). The session ends with this error and keeps no partial text for the caller.
    static let deviceLost = VoiceHelperError(
        code: "audio_device_lost",
        message: "The microphone was disconnected or changed, so voice input stopped."
    )
}

/// Protocol 5: whether an `AVAudioEngineConfigurationChange` during a capture means the microphone
/// was lost. Opening a chosen (non-default) input switches the engine's input unit to that device,
/// and Core Audio may post the switch's own configuration change just after the engine started; that
/// echo is not a loss. Anything else is: the engine stopped itself, its input unit now uses another
/// device (or none, or the capture device is unknown), the device is no longer alive, or its input
/// format changed under the running tap.
func configurationChangeIsDeviceLoss(
    engineRunning: Bool,
    currentDevice: UInt32?,
    captureDevice: UInt32?,
    deviceAlive: Bool,
    formatUnchanged: Bool
) -> Bool {
    guard engineRunning, let captureDevice, let currentDevice, currentDevice == captureDevice else { return true }
    return !(deviceAlive && formatUnchanged)
}

/// Longest simulated capture before a test device loss (`testDeviceLossAfterMs`), milliseconds.
let voiceTestDeviceLossMaxMs: Double = 600_000

/// `start`'s test-only `testDeviceLossAfterMs` (protocol 5), in seconds. Only a `--allow-test-audio`
/// helper reading a test audio file accepts it: that file input then reports the microphone as lost
/// after this much audio, so the device-loss path can be tested without hardware. Absent is nil;
/// anything else, or the param without test audio, is refused.
func testDeviceLossParam(_ params: [String: Any], testAudio: Bool) throws -> Double? {
    guard let value = params["testDeviceLossAfterMs"] else { return nil }
    guard testAudio else {
        throw VoiceHelperError.invalidRequest("Test device loss needs a test audio file.")
    }
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.isFinite, number.doubleValue >= 100, number.doubleValue <= voiceTestDeviceLossMaxMs
    else {
        throw VoiceHelperError.invalidRequest("testDeviceLossAfterMs must be a number from 100 to 600000.")
    }
    return number.doubleValue / 1_000
}

// MARK: - Envelope

struct VoiceRequest {
    let id: Int
    let method: String
    let params: [String: Any]
}

func parseVoiceRequestLine(_ line: String) throws -> VoiceRequest {
    guard let data = line.data(using: .utf8),
          let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else {
        throw VoiceHelperError.invalidRequest("The request is not a JSON object.")
    }
    guard let idNumber = object["id"] as? NSNumber, CFGetTypeID(idNumber) != CFBooleanGetTypeID() else {
        throw VoiceHelperError.invalidRequest("The request has no numeric id.")
    }
    let id = idNumber.intValue
    guard let method = object["method"] as? String, !method.isEmpty else {
        throw VoiceHelperError.invalidRequest("The request has no method.")
    }
    let params = object["params"] as? [String: Any] ?? [:]
    return VoiceRequest(id: id, method: method, params: params)
}

/// The numeric id of a line that failed to parse, when it has one.
func requestIdIfPresent(_ line: String) -> Int? {
    guard let data = line.data(using: .utf8),
          let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let id = object["id"] as? NSNumber
    else { return nil }
    return id.intValue
}

func encodeLine(_ object: [String: Any]) -> String {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes, .sortedKeys]),
          let text = String(data: data, encoding: .utf8)
    else {
        return #"{"type":"response","ok":false,"error":{"code":"internal","message":"Unencodable message."}}"#
    }
    return text
}

func readyLine(osVersion: String, engine: String, testAudio: Bool = false) -> String {
    encodeLine([
        "type": "ready",
        "protocolVersion": voiceProtocolVersion,
        "helperVersion": voiceHelperVersion,
        "osVersion": osVersion,
        "engine": engine,
        "testAudio": testAudio,
    ])
}

func responseLine(id: Int, result: [String: Any]) -> String {
    encodeLine(["type": "response", "id": id, "ok": true, "result": result])
}

func errorLine(id: Int?, error: VoiceHelperError) -> String {
    var object: [String: Any] = [
        "type": "response",
        "ok": false,
        "error": ["code": error.code, "message": error.message],
    ]
    if let id { object["id"] = id }
    return encodeLine(object)
}

struct VoiceWordTimestamp: Sendable, Equatable {
    let text: String
    /// Seconds from the beginning of the current audio session; nil when recognition supplied no word range.
    let start: Double?
    let end: Double?

    var json: [String: Any] {
        [
            "text": text,
            "start": start as Any? ?? NSNull(),
            "end": end as Any? ?? NSNull(),
        ]
    }
}

func transcriptEventLine(session: String, text: String, final: Bool, words: [VoiceWordTimestamp] = []) -> String {
    encodeLine([
        "type": "event",
        "session": session,
        "event": "transcript",
        "text": clampTranscript(text),
        "final": final,
        "words": words.prefix(voiceMaxWordTimestamps).map(\.json),
    ])
}

func endedEventLine(session: String, reason: String, text: String, error: VoiceHelperError? = nil, audio: Data? = nil) -> String {
    var object: [String: Any] = [
        "type": "event",
        "session": session,
        "event": "ended",
        "reason": reason,
        "text": clampTranscript(text),
    ]
    if let error { object["error"] = ["code": error.code, "message": error.message] }
    // Record mode: the whole recording as a WAV file (specs/voice-input.md, "Transcription engine").
    if let audio { object["audio"] = audio.base64EncodedString() }
    return encodeLine(object)
}

// MARK: - Recording (record mode)

/// Record mode keeps 16 kHz mono signed 16-bit PCM.
let voiceRecordingSampleRate = 16_000
/// The recording never exceeds the session time limit.
let voiceRecordingMaxBytes = Int(voiceSessionTimeLimitSeconds) * voiceRecordingSampleRate * 2

/// A RIFF/WAVE file around 16-bit mono little-endian PCM.
func wavFile(pcm16 pcm: Data, sampleRate: Int = voiceRecordingSampleRate) -> Data {
    var header = Data("RIFF".utf8)
    func word(_ value: UInt16) { var v = value.littleEndian; withUnsafeBytes(of: &v) { header.append(contentsOf: $0) } }
    func dword(_ value: UInt32) { var v = value.littleEndian; withUnsafeBytes(of: &v) { header.append(contentsOf: $0) } }
    dword(UInt32(pcm.count + 36)); header.append(Data("WAVEfmt ".utf8))
    dword(16); word(1); word(1); dword(UInt32(sampleRate)); dword(UInt32(sampleRate * 2)); word(2); word(16)
    header.append(Data("data".utf8)); dword(UInt32(pcm.count))
    return header + pcm
}

/// Converts float samples (-1…1) to 16-bit little-endian PCM, clamping out-of-range values.
func pcm16(fromFloats samples: UnsafeBufferPointer<Float>) -> Data {
    var data = Data(capacity: samples.count * 2)
    for sample in samples {
        let clamped = max(-1, min(1, sample.isFinite ? sample : 0))
        var value = Int16(clamped * Float(Int16.max)).littleEndian
        withUnsafeBytes(of: &value) { data.append(contentsOf: $0) }
    }
    return data
}

/// `start`'s `mode`: `recognize` (default), `record` or `conversation`. Anything else is refused.
func sessionMode(_ params: [String: Any]) throws -> String {
    guard let value = params["mode"] else { return "recognize" }
    guard let mode = value as? String, mode == "recognize" || mode == "record" || mode == "conversation" else {
        throw VoiceHelperError.invalidRequest("mode must be recognize, record or conversation.")
    }
    return mode
}

// MARK: - Params

func stringParam(_ params: [String: Any], _ key: String) -> String? {
    guard let value = params[key] as? String else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

func boolParam(_ params: [String: Any], _ key: String, default fallback: Bool) -> Bool {
    guard let value = params[key] as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { return fallback }
    return value.boolValue
}

/// Session ids come from Main (UUIDs); anything else is refused.
func isValidSessionId(_ value: String) -> Bool {
    value.count <= 64 && value.range(of: #"^[A-Za-z0-9-]+$"#, options: .regularExpression) != nil
}

/// `"system"` or a BCP-47 style tag (`en`, `en-US`, `zh-Hans-CN`); underscores become hyphens.
/// Returns nil for anything else.
func normalizeLanguageTag(_ raw: String?) -> String? {
    guard let raw else { return "system" }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed.lowercased() == "system" { return "system" }
    let tag = trimmed.replacingOccurrences(of: "_", with: "-")
    guard tag.count <= 35,
          tag.range(of: #"^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$"#, options: .regularExpression) != nil
    else { return nil }
    return tag
}

func allowsTestAudio(_ arguments: [String]) -> Bool {
    arguments.dropFirst().contains(voiceAllowTestAudioFlag)
}

func enablesVoiceProcessing(_ arguments: [String]) -> Bool {
    arguments.dropFirst().contains(voiceProcessingFlag)
}

func voiceProcessingParam(_ params: [String: Any], defaultValue: Bool) throws -> Bool {
    guard let value = params["voiceProcessing"] else { return defaultValue }
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
        throw VoiceHelperError.invalidRequest("voiceProcessing must be a boolean.")
    }
    return number.boolValue
}

/// Exit status of a helper started with an invalid `--exit-after` value.
let voiceInvalidArgumentsStatus: Int32 = 2

/// `--exit-after <seconds>`: absent (nil), a lifetime of 1…3600 seconds, or refused.
enum ExitAfterArgument: Equatable {
    case seconds(Double)
    case invalid
}

func exitAfterArgument(_ arguments: [String]) -> ExitAfterArgument? {
    let args = Array(arguments.dropFirst())
    guard let index = args.firstIndex(of: voiceExitAfterFlag) else { return nil }
    guard index + 1 < args.count,
          let seconds = Double(args[index + 1]), seconds.isFinite, seconds >= 1, seconds <= 3600
    else { return .invalid }
    return .seconds(seconds)
}

/// How many of the user's dictionary terms reach a recognizer: all of them when it recognizes (a
/// term that repeats a built-in string is still given to it), none when the session only records.
func appliedVocabularyCount(_ vocabulary: [String], recognizes: Bool) -> Int {
    recognizes ? vocabulary.count : 0
}

// MARK: - Dictionary and input device (specs/voice-input.md, "Microphone and dictionary")

/// `start`'s `vocabulary`: trimmed, de-duplicated (case-insensitively), at most
/// `voiceMaxVocabularyTerms` terms of at most `voiceMaxVocabularyTermCharacters` characters.
/// Anything that is not an array of strings is refused.
func vocabularyParam(_ params: [String: Any]) throws -> [String] {
    guard let value = params["vocabulary"] else { return [] }
    guard let items = value as? [Any] else {
        throw VoiceHelperError.invalidRequest("vocabulary must be an array of strings.")
    }
    var seen = Set<String>()
    var terms: [String] = []
    for item in items {
        guard let text = item as? String else {
            throw VoiceHelperError.invalidRequest("vocabulary must be an array of strings.")
        }
        let term = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if term.isEmpty || term.count > voiceMaxVocabularyTermCharacters { continue }
        if seen.insert(term.lowercased()).inserted { terms.append(term) }
        if terms.count == voiceMaxVocabularyTerms { break }
    }
    return terms
}

/// The recognizer's contextual strings: the built-in ones, then the user's dictionary.
func contextualStrings(base: [String], vocabulary: [String]) -> [String] {
    var seen = Set<String>()
    var merged: [String] = []
    for term in base + vocabulary where seen.insert(term.lowercased()).inserted {
        merged.append(term)
    }
    return merged
}

/// `start`'s `inputDevice`: a Core Audio device UID (or a device name); nil means the system default.
func inputDeviceParam(_ params: [String: Any]) throws -> String? {
    guard let value = params["inputDevice"] else { return nil }
    guard let text = value as? String else { throw VoiceHelperError.invalidRequest("inputDevice must be a string.") }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed == "default" { return nil }
    guard trimmed.count <= 512 else { throw VoiceHelperError.invalidRequest("inputDevice is too long.") }
    return trimmed
}

struct VoiceInputDevice: Equatable {
    let id: String
    let name: String
    let isDefault: Bool
}

/// The device a request names: by UID first, then by exact name. Nil means the system default
/// (nothing requested, or the named device is not connected).
func resolveInputDevice(_ requested: String?, among devices: [VoiceInputDevice]) -> VoiceInputDevice? {
    guard let requested else { return nil }
    return devices.first { $0.id == requested } ?? devices.first { $0.name == requested }
}

func inputDevicesResult(_ devices: [VoiceInputDevice]) -> [String: Any] {
    ["devices": devices.map { ["id": $0.id, "name": $0.name, "isDefault": $0.isDefault] as [String: Any] }]
}

/// `start`'s result: the language used, the input (`"testAudio"`, `"default"` or a device UID),
/// how many dictionary terms reached a recognizer (0 when the session does not recognize), and
/// whether hardware voice processing is active on the capture source.
func startResult(resolvedLanguage: String, input: String, vocabularyTerms: Int, voiceProcessing: Bool? = nil) -> [String: Any] {
    var result: [String: Any] = ["resolvedLanguage": resolvedLanguage, "input": input, "vocabularyTerms": vocabularyTerms]
    if let voiceProcessing { result["voiceProcessing"] = voiceProcessing }
    return result
}

// MARK: - Permission names

/// `AVAuthorizationStatus` raw values: notDetermined 0, restricted 1, denied 2, authorized 3.
func microphonePermissionName(rawValue: Int) -> String {
    switch rawValue {
    case 0: return "notDetermined"
    case 1: return "restricted"
    case 2: return "denied"
    case 3: return "granted"
    default: return "denied"
    }
}

/// `SFSpeechRecognizerAuthorizationStatus` raw values: notDetermined 0, denied 1, restricted 2, authorized 3.
func speechPermissionName(rawValue: Int) -> String {
    switch rawValue {
    case 0: return "notDetermined"
    case 1: return "denied"
    case 2: return "restricted"
    case 3: return "granted"
    default: return "denied"
    }
}

// MARK: - Transcript assembly

/// Strips automatic sentence/clause punctuation when `punctuation` is off on engines such as
/// `SpeechTranscriber` that emit punctuated segments by default. Keeps apostrophes inside words and
/// periods between digits (e.g. "don't", "3.14").
func stripSpeechTranscriberPunctuation(_ text: String) -> String {
    guard !text.isEmpty else { return text }
    let removed = text.replacingOccurrences(of: #"[,\?!;:…]"#, with: "", options: .regularExpression)
    // Drop periods except between digits (e.g. version numbers or decimals).
    return removed.replacingOccurrences(of: #"(?<!\d)\.|\.(?!\d)"#, with: "", options: .regularExpression)
}

func clampTranscript(_ text: String) -> String {
    text.count <= voiceMaxTranscriptCharacters ? text : String(text.prefix(voiceMaxTranscriptCharacters))
}

/// Joins two transcript segments with one space, unless the second starts with punctuation that
/// attaches to the previous word.
func joinTranscriptSegments(_ first: String, _ second: String) -> String {
    let head = first.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
    let tail = second.replacingOccurrences(of: #"^\s+"#, with: "", options: .regularExpression)
    if head.isEmpty { return tail }
    if tail.isEmpty { return head }
    let attaching: Set<Character> = [".", ",", "!", "?", ";", ":", ")", "]", "}", "…", "'", "’"]
    return attaching.contains(tail.first!) ? head + tail : head + " " + tail
}

/// The whole text of a session: finalized segments followed by the segment still being recognized.
///
/// SpeechAnalyzer reports each audio range as volatile results that end with one final result for
/// that range. SFSpeechRecognizer reports the whole request each time (`replaceAll`).
struct TranscriptAssembler {
    private(set) var finalized = ""
    private(set) var volatile = ""
    private(set) var finalizedWordTimestamps: [VoiceWordTimestamp] = []
    private(set) var volatileWordTimestamps: [VoiceWordTimestamp] = []

    var text: String { joinTranscriptSegments(finalized, volatile) }
    var wordTimestamps: [VoiceWordTimestamp] {
        var result: [VoiceWordTimestamp] = []
        var characters = 0
        for word in finalizedWordTimestamps + volatileWordTimestamps {
            guard result.count < voiceMaxWordTimestamps,
                  characters + word.text.count <= voiceMaxTranscriptCharacters else { break }
            result.append(word)
            characters += word.text.count
        }
        return result
    }

    private func bounded(_ words: [VoiceWordTimestamp], after existing: [VoiceWordTimestamp] = []) -> [VoiceWordTimestamp] {
        var count = existing.count
        var characters = existing.reduce(0) { $0 + $1.text.count }
        var result: [VoiceWordTimestamp] = []
        for word in words {
            guard count < voiceMaxWordTimestamps,
                  characters + word.text.count <= voiceMaxTranscriptCharacters else { break }
            result.append(word)
            count += 1
            characters += word.text.count
        }
        return result
    }

    mutating func apply(segment: String, isFinal: Bool, wordTimestamps: [VoiceWordTimestamp] = []) {
        if isFinal {
            finalized = joinTranscriptSegments(finalized, segment)
            volatile = ""
            finalizedWordTimestamps.append(contentsOf: bounded(wordTimestamps, after: finalizedWordTimestamps))
            volatileWordTimestamps = []
        } else {
            volatile = segment
            volatileWordTimestamps = bounded(wordTimestamps)
        }
    }

    mutating func replaceAll(_ text: String, wordTimestamps: [VoiceWordTimestamp] = []) {
        finalized = ""
        volatile = text
        finalizedWordTimestamps = []
        volatileWordTimestamps = bounded(wordTimestamps)
    }

    /// Conversation commits: hands over the finalized text and keeps any newer volatile segment.
    mutating func takeFinalized() -> String {
        let text = finalized
        finalized = ""
        finalizedWordTimestamps = []
        return text
    }

    /// Conversation commits when nothing was finalized in time: hands over everything.
    mutating func takeAll() -> String {
        let text = self.text
        finalized = ""
        volatile = ""
        finalizedWordTimestamps = []
        volatileWordTimestamps = []
        return text
    }
}

// MARK: - Conversation mode (specs/voice-conversation.md)

/// Level events cover about this much audio.
let voiceLevelFrameSeconds = 0.1
/// Quietest level reported (digital silence).
let voiceLevelFloorDb = -100.0
/// Recording kept between two commits when the engine transcribes (2 minutes of 16 kHz 16-bit mono).
let voiceConversationMaxUtteranceBytes = 120 * voiceRecordingSampleRate * 2
/// Contextual strings that help the recognizer spell the product name (wake word and requests).
let voiceContextualStrings = ["Orvlet", "Hey Orvlet"]

/// dBFS of a mean square value, clamped to -100…0.
func levelDb(meanSquare: Double) -> Double {
    guard meanSquare.isFinite, meanSquare > 0 else { return voiceLevelFloorDb }
    let db = 10 * log10(meanSquare)
    return max(voiceLevelFloorDb, min(0, db))
}

/// Sum of squares of float samples (-1…1); non-finite samples count as silence.
func sumOfSquares(floats samples: UnsafeBufferPointer<Float>) -> Double {
    var sum = 0.0
    for sample in samples where sample.isFinite {
        let value = Double(sample)
        sum += value * value
    }
    return sum
}

/// Sum of squares of 16-bit samples, scaled to -1…1.
func sumOfSquares(int16 samples: UnsafeBufferPointer<Int16>) -> Double {
    var sum = 0.0
    for sample in samples {
        let value = Double(sample) / Double(Int16.max)
        sum += value * value
    }
    return sum
}

/// Groups samples into ~100 ms frames and returns one level (dBFS) per completed frame.
struct LevelAccumulator {
    private var sum = 0.0
    private var count = 0

    mutating func add(sumOfSquares: Double, sampleCount: Int, sampleRate: Double) -> [Double] {
        guard sampleCount > 0, sampleRate > 0 else { return [] }
        sum += sumOfSquares
        count += sampleCount
        let frame = max(1, Int(sampleRate * voiceLevelFrameSeconds))
        guard count >= frame else { return [] }
        let level = levelDb(meanSquare: sum / Double(count))
        sum = 0
        count = 0
        return [level]
    }
}

func levelEventLine(session: String, db: Double) -> String {
    // One decimal is plenty for voice activity detection and keeps the lines short.
    encodeLine(["type": "event", "session": session, "event": "level", "db": (db * 10).rounded() / 10])
}

/// Native VAD transition event from `Speech.SpeechDetector` (ANE VAD on macOS 26+).
func activityEventLine(session: String, speaking: Bool, source: String = "speechDetector", atMs: Double) -> String {
    let timestampMs = atMs.isFinite && atMs >= 0 ? (atMs * 10).rounded() / 10 : 0
    return encodeLine([
        "type": "event",
        "session": session,
        "event": "activity",
        "speaking": speaking,
        "source": source,
        "atMs": timestampMs,
    ])
}

/// `start`'s `recognize` for conversation sessions: true (default) recognizes on device, false records.
func conversationRecognizes(_ params: [String: Any]) -> Bool {
    boolParam(params, "recognize", default: true)
}

/// Protocol 4: a recording conversation may stream its PCM to Main instead of keeping it for
/// `commit` (specs/voice-silero-whisper-v153-row1124.md). Streaming never recognizes.
func conversationStreams(_ params: [String: Any]) throws -> Bool {
    let streams = boolParam(params, "stream", default: false)
    if streams && conversationRecognizes(params) {
        throw VoiceHelperError.invalidRequest("A streaming conversation records; it cannot also recognize.")
    }
    return streams
}

/// Most samples one `audio` event carries (1 s at 16 kHz).
let voiceAudioEventMaxSamples = 16_000

/// One streamed PCM chunk: 16 kHz mono signed 16-bit little-endian, base64.
func audioEventLine(session: String, pcm: Data) -> String {
    encodeLine(["type": "event", "session": session, "event": "audio", "pcm": pcm.base64EncodedString()])
}

/// `commit`'s result: the utterance's text, and its recording when the session records.
func commitResult(text: String, audio: Data?) -> [String: Any] {
    var result: [String: Any] = ["text": clampTranscript(text)]
    if let audio { result["audio"] = audio.base64EncodedString() }
    return result
}

/// Appends PCM and keeps only the newest `limit` bytes (whole 16-bit samples).
func appendBounded(_ buffer: inout Data, _ bytes: Data, limit: Int) {
    buffer.append(bytes)
    let excess = buffer.count - limit
    if excess > 0 {
        let drop = min(buffer.count, excess + (excess % 2))
        buffer = Data(buffer.dropFirst(drop))
    }
}
