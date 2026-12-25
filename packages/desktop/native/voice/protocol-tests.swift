import Foundation

/// Unit tests for the voice helper protocol and its pure logic. Run with:
///   swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift protocol-tests.swift -o /tmp/voice-tests && /tmp/voice-tests
///
/// Audio capture and recognition are not exercised here; tests/desktop-voice-input.test.ts runs the
/// built helper on a generated audio file, and specs/voice-input.md lists the real-app checks.

@main struct ProtocolTests {
    static func main() {
        var failures: [String] = []

        func check(_ name: String, _ condition: Bool) {
            print(condition ? "[OK] \(name)" : "[FAIL] \(name)")
            if !condition { failures.append(name) }
        }

        func object(_ line: String) -> [String: Any]? {
            (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any]
        }

        // Envelope parsing.
        if let request = try? parseVoiceRequestLine(#"{"id":7,"method":"start","params":{"session":"abc-1","language":"en-US","punctuation":false}}"#) {
            check("request id", request.id == 7)
            check("request method", request.method == "start")
            check("string param", stringParam(request.params, "session") == "abc-1")
            check("bool param", boolParam(request.params, "punctuation", default: true) == false)
            check("bool param default", boolParam(request.params, "missing", default: true) == true)
        } else {
            check("request parses", false)
        }
        check("params default to empty", (try? parseVoiceRequestLine(#"{"id":1,"method":"status"}"#))?.params.isEmpty == true)
        check("non-object rejected", (try? parseVoiceRequestLine("[1,2]")) == nil)
        check("boolean id rejected", (try? parseVoiceRequestLine(#"{"id":true,"method":"status"}"#)) == nil)
        check("missing method rejected", (try? parseVoiceRequestLine(#"{"id":1}"#)) == nil)
        check("id recovered from bad request", requestIdIfPresent(#"{"id":9}"#) == 9)
        check("bool param rejects numbers", boolParam(["flag": 1], "flag", default: false) == false)

        // Record mode.
        let wav = wavFile(pcm16: Data([1, 0, 2, 0]))
        check("wav header size", wav.count == 48)
        check("wav riff", String(decoding: wav.prefix(4), as: UTF8.self) == "RIFF")
        check("wav rate", wav[24] == 0x80 && wav[25] == 0x3E)
        check("wav data length", wav[40] == 4)
        let floats: [Float] = [0, 1, -1, 2, .nan]
        let pcm = floats.withUnsafeBufferPointer { pcm16(fromFloats: $0) }
        check("pcm16 size", pcm.count == 10)
        check("pcm16 full scale", pcm[2] == 0xFF && pcm[3] == 0x7F)
        check("pcm16 clamps", pcm[6] == 0xFF && pcm[7] == 0x7F)
        check("pcm16 nan is silence", pcm[8] == 0 && pcm[9] == 0)
        check("mode default", (try? sessionMode([:])) == "recognize")
        check("mode record", (try? sessionMode(["mode": "record"])) == "record")
        check("mode refused", (try? sessionMode(["mode": "stream"])) == nil)
        if let ended = object(endedEventLine(session: "s", reason: "stopped", text: "", audio: Data([1, 2]))) {
            check("ended carries audio", ended["audio"] as? String == "AQI=")
        } else {
            check("ended with audio parses", false)
        }
        check("ended without audio", object(endedEventLine(session: "s", reason: "cancelled", text: ""))?["audio"] == nil)

        // Lines.
        let ready = object(readyLine(osVersion: "27.0.0", engine: "speechAnalyzer"))
        check("ready type", ready?["type"] as? String == "ready")
        check("ready protocol", ready?["protocolVersion"] as? Int == voiceProtocolVersion)
        check("ready engine", ready?["engine"] as? String == "speechAnalyzer")
        let response = object(responseLine(id: 3, result: ["text": "hi"]))
        check("response ok", response?["ok"] as? Bool == true && response?["id"] as? Int == 3)
        let failure = object(errorLine(id: nil, error: .busy))
        check("error without id", failure?["id"] == nil && (failure?["error"] as? [String: Any])?["code"] as? String == "busy")
        let transcript = object(transcriptEventLine(session: "s", text: "hello", final: false))
        check("transcript event", transcript?["event"] as? String == "transcript" && transcript?["final"] as? Bool == false)
        let timedTranscript = object(transcriptEventLine(
            session: "s",
            text: "hello world",
            final: true,
            words: [VoiceWordTimestamp(text: "hello", start: 0.1, end: 0.3), VoiceWordTimestamp(text: "world", start: 0.4, end: 0.8)]
        ))
        let timedWords = timedTranscript?["words"] as? [[String: Any]]
        check("transcript carries word timings", timedWords?.count == 2 && timedWords?[0]["text"] as? String == "hello")
        check("word timing is in source seconds", timedWords?[1]["start"] as? Double == 0.4 && timedWords?[1]["end"] as? Double == 0.8)
        let ended = object(endedEventLine(session: "s", reason: "error", text: "", error: .microphoneMissing))
        check("ended event error", (ended?["error"] as? [String: Any])?["code"] as? String == "microphone_permission_missing")
        check("line has no raw newline", !transcriptEventLine(session: "s", text: "a\nb", final: true).contains("\n"))
        let long = String(repeating: "x", count: voiceMaxTranscriptCharacters + 50)
        check("transcript clamped", (object(transcriptEventLine(session: "s", text: long, final: true))?["text"] as? String)?.count == voiceMaxTranscriptCharacters)

        // Session ids and languages.
        check("uuid session id", isValidSessionId("3f2b8c1e-0000-4000-8000-000000000000"))
        check("session id rejects slash", !isValidSessionId("../x"))
        check("session id rejects empty", !isValidSessionId(""))
        check("language nil is system", normalizeLanguageTag(nil) == "system")
        check("language system", normalizeLanguageTag(" System ") == "system")
        check("language underscore", normalizeLanguageTag("en_US") == "en-US")
        check("language script", normalizeLanguageTag("zh-Hans-CN") == "zh-Hans-CN")
        check("language rejects junk", normalizeLanguageTag("en US") == nil)
        check("language rejects path", normalizeLanguageTag("../../etc") == nil)

        // Test audio flag.
        check("test audio flag", allowsTestAudio(["orvlet-voice", "--allow-test-audio"]))
        check("no test audio by default", !allowsTestAudio(["orvlet-voice"]))
        check("flag must be an argument", !allowsTestAudio(["--allow-test-audio"]))
        check("exit after", exitAfterArgument(["orvlet-voice", "--allow-test-audio", "--exit-after", "60"]) == .seconds(60))
        check("exit after absent", exitAfterArgument(["orvlet-voice"]) == nil)
        check("exit after needs a value", exitAfterArgument(["orvlet-voice", "--exit-after"]) == .invalid)
        check("exit after refuses zero", exitAfterArgument(["orvlet-voice", "--exit-after", "0"]) == .invalid)
        check("exit after refuses junk", exitAfterArgument(["orvlet-voice", "--exit-after", "soon"]) == .invalid)
        check("exit after refuses a day", exitAfterArgument(["orvlet-voice", "--exit-after", "86400"]) == .invalid)
        check("dictionary count with a built-in duplicate", appliedVocabularyCount(["Orvlet", "Kubernetes"], recognizes: true) == 2)
        check("dictionary count when recording", appliedVocabularyCount(["Kubernetes"], recognizes: false) == 0)
        let testReady = object(readyLine(osVersion: "27.0.0", engine: "speechAnalyzer", testAudio: true))
        check("ready reports test audio", testReady?["testAudio"] as? Bool == true)
        check("ready without test audio", object(readyLine(osVersion: "27.0.0", engine: "sfSpeech"))?["testAudio"] as? Bool == false)
        check("stream defaults off", (try? conversationStreams([:])) == false)
        check("stream records", (try? conversationStreams(["stream": true, "recognize": false])) == true)
        check("stream refuses recognizing", (try? conversationStreams(["stream": true])) == nil)
        let audio = object(audioEventLine(session: "s", pcm: Data([1, 2, 3, 4])))
        check("audio event", audio?["event"] as? String == "audio" && audio?["pcm"] as? String == "AQIDBA==" && audio?["session"] as? String == "s")
        check("test audio refusal is invalid_request", VoiceHelperError.testAudioOnly("the microphone").code == "invalid_request")

        // Dictionary and input device.
        check("vocabulary default", (try? vocabularyParam([:])) == [])
        check("vocabulary trims and dedupes", (try? vocabularyParam(["vocabulary": [" Kubernetes ", "kubernetes", "", "OAuth"]])) == ["Kubernetes", "OAuth"])
        check("vocabulary rejects a string", (try? vocabularyParam(["vocabulary": "Kubernetes"])) == nil)
        check("vocabulary rejects numbers", (try? vocabularyParam(["vocabulary": ["a", 1]])) == nil)
        let many = (0..<300).map { "term\($0)" }
        check("vocabulary capped", (try? vocabularyParam(["vocabulary": many]))?.count == voiceMaxVocabularyTerms)
        let longTerm = String(repeating: "x", count: voiceMaxVocabularyTermCharacters + 1)
        check("vocabulary drops long terms", (try? vocabularyParam(["vocabulary": [longTerm, "ok"]])) == ["ok"])
        check("contextual strings merge", contextualStrings(base: ["Orvlet", "Hey Orvlet"], vocabulary: ["orvlet", "Kubernetes"]) == ["Orvlet", "Hey Orvlet", "Kubernetes"])
        check("input device default", (try? inputDeviceParam([:])) == .some(nil))
        check("input device default keyword", (try? inputDeviceParam(["inputDevice": "default"])) == .some(nil))
        check("input device uid", (try? inputDeviceParam(["inputDevice": " BuiltInMicrophoneDevice "])) == "BuiltInMicrophoneDevice")
        check("input device rejects numbers", (try? inputDeviceParam(["inputDevice": 3])) == nil)
        let devices = [
            VoiceInputDevice(id: "BuiltInMicrophoneDevice", name: "MacBook Pro Microphone", isDefault: true),
            VoiceInputDevice(id: "AppleUSBAudioEngine:1", name: "USB Mic", isDefault: false),
        ]
        check("device by uid", resolveInputDevice("AppleUSBAudioEngine:1", among: devices)?.name == "USB Mic")
        check("device by name", resolveInputDevice("USB Mic", among: devices)?.id == "AppleUSBAudioEngine:1")
        check("missing device is default", resolveInputDevice("Gone", among: devices) == nil)
        check("no request is default", resolveInputDevice(nil, among: devices) == nil)
        let listed = inputDevicesResult(devices)["devices"] as? [[String: Any]]
        check("devices result", listed?.count == 2 && listed?[0]["isDefault"] as? Bool == true)
        let started = startResult(resolvedLanguage: "en-US", input: "testAudio", vocabularyTerms: 2)
        check("start result", started["input"] as? String == "testAudio" && started["vocabularyTerms"] as? Int == 2)

        // Permission names.
        check("mic not determined", microphonePermissionName(rawValue: 0) == "notDetermined")
        check("mic restricted", microphonePermissionName(rawValue: 1) == "restricted")
        check("mic denied", microphonePermissionName(rawValue: 2) == "denied")
        check("mic granted", microphonePermissionName(rawValue: 3) == "granted")
        check("speech denied", speechPermissionName(rawValue: 1) == "denied")
        check("speech restricted", speechPermissionName(rawValue: 2) == "restricted")
        check("unknown is denied", microphonePermissionName(rawValue: 99) == "denied")

        // Transcript assembly.
        check("join adds space", joinTranscriptSegments("Hello", "world") == "Hello world")
        check("join trims", joinTranscriptSegments("Hello ", "  world") == "Hello world")
        check("join punctuation", joinTranscriptSegments("Hello", ", world") == "Hello, world")
        check("join empty head", joinTranscriptSegments("", " world") == "world")
        check("join empty tail", joinTranscriptSegments("Hello", "") == "Hello")
        var assembler = TranscriptAssembler()
        assembler.apply(segment: "Hello", isFinal: false)
        check("volatile shown", assembler.text == "Hello")
        assembler.apply(segment: "Hello there", isFinal: false)
        check("volatile replaced", assembler.text == "Hello there")
        assembler.apply(segment: "Hello there.", isFinal: true)
        check("final kept", assembler.text == "Hello there.")
        assembler.apply(segment: "How are", isFinal: false)
        check("next segment appended", assembler.text == "Hello there. How are")
        assembler.apply(segment: "How are you?", isFinal: true)
        check("second final", assembler.text == "Hello there. How are you?" && assembler.volatile.isEmpty)
        assembler.replaceAll("Whole request")
        check("replace all", assembler.text == "Whole request")
        let helloTiming = VoiceWordTimestamp(text: "Hello", start: 0.1, end: 0.3)
        let worldTiming = VoiceWordTimestamp(text: "world", start: 0.4, end: 0.8)
        let againTiming = VoiceWordTimestamp(text: "again", start: 1.0, end: 1.2)
        var timedAssembler = TranscriptAssembler()
        timedAssembler.apply(segment: "Hello", isFinal: false, wordTimestamps: [helloTiming])
        timedAssembler.apply(segment: "Hello world", isFinal: false, wordTimestamps: [helloTiming, worldTiming])
        check("volatile word times replace together", timedAssembler.wordTimestamps == [helloTiming, worldTiming])
        timedAssembler.apply(segment: "Hello world", isFinal: true, wordTimestamps: [helloTiming, worldTiming])
        timedAssembler.apply(segment: "again", isFinal: false, wordTimestamps: [againTiming])
        check("final and volatile word times keep transcript order", timedAssembler.wordTimestamps == [helloTiming, worldTiming, againTiming])
        check("commit removes only final word times", timedAssembler.takeFinalized() == "Hello world" && timedAssembler.wordTimestamps == [againTiming])

        // Conversation mode (specs/voice-conversation.md).
        check("mode conversation", (try? sessionMode(["mode": "conversation"])) == "conversation")
        check("conversation recognizes by default", conversationRecognizes([:]))
        check("conversation can record", !conversationRecognizes(["recognize": false]))
        var utterances = TranscriptAssembler()
        utterances.apply(segment: "Turn on the lights.", isFinal: true)
        utterances.apply(segment: "And", isFinal: false)
        check("commit takes finalized", utterances.takeFinalized() == "Turn on the lights." && utterances.text == "And")
        check("commit take all", utterances.takeAll() == "And" && utterances.text.isEmpty)
        check("level of silence", levelDb(meanSquare: 0) == voiceLevelFloorDb)
        check("level of full scale", levelDb(meanSquare: 1) == 0)
        check("level clamps", levelDb(meanSquare: 4) == 0 && levelDb(meanSquare: .nan) == voiceLevelFloorDb)
        check("level of half amplitude", abs(levelDb(meanSquare: 0.25) - (-6.0206)) < 0.001)
        let square: [Float] = Array(repeating: 0.5, count: 800) + [.infinity]
        let squares = square.withUnsafeBufferPointer { sumOfSquares(floats: $0) }
        check("sum of squares skips non-finite", abs(squares - 200) < 0.0001)
        let ints: [Int16] = [Int16.max, Int16.min + 1, 0, 0]
        check("int16 sum of squares", abs(ints.withUnsafeBufferPointer { sumOfSquares(int16: $0) } - 2) < 0.0001)
        var meter = LevelAccumulator()
        check("level waits for a frame", meter.add(sumOfSquares: 100, sampleCount: 800, sampleRate: 16_000).isEmpty)
        let levels = meter.add(sumOfSquares: 100, sampleCount: 800, sampleRate: 16_000)
        check("level per 100 ms frame", levels.count == 1 && abs(levels[0] - levelDb(meanSquare: 200.0 / 1600.0)) < 0.0001)
        check("level resets", meter.add(sumOfSquares: 0, sampleCount: 1600, sampleRate: 16_000) == [voiceLevelFloorDb])
        let level = object(levelEventLine(session: "s", db: -42.345))
        check("level event", level?["event"] as? String == "level" && level?["db"] as? Double == -42.3)
        check("commit result text", commitResult(text: "hi", audio: nil)["audio"] == nil)
        check("commit result audio", commitResult(text: "", audio: Data([1, 2]))["audio"] as? String == "AQI=")
        var bounded = Data([1, 2, 3, 4])
        appendBounded(&bounded, Data([5, 6, 7, 8]), limit: 6)
        check("bounded keeps newest whole samples", bounded == Data([3, 4, 5, 6, 7, 8]))
        appendBounded(&bounded, Data([9]), limit: 6)
        check("bounded drops an even count", bounded.count <= 6 && bounded.last == 9)

        // Protocol 5: a lost microphone, and its test-only simulation.
        check("device lost code", VoiceHelperError.deviceLost.code == "audio_device_lost")
        let lostLine = object(endedEventLine(session: "s", reason: "error", text: "", error: .deviceLost))
        check("device lost ended event", (lostLine?["error"] as? [String: Any])?["code"] as? String == "audio_device_lost" && lostLine?["audio"] == nil)
        func lossOutcome(_ params: [String: Any], testAudio: Bool) -> String {
            do {
                guard let seconds = try testDeviceLossParam(params, testAudio: testAudio) else { return "absent" }
                return String(seconds)
            } catch {
                return "refused"
            }
        }
        check("device loss absent", lossOutcome([:], testAudio: false) == "absent")
        check("device loss in seconds", lossOutcome(["testDeviceLossAfterMs": 1500], testAudio: true) == "1.5")
        check("device loss needs test audio", lossOutcome(["testDeviceLossAfterMs": 1500], testAudio: false) == "refused")
        check("device loss bounds", lossOutcome(["testDeviceLossAfterMs": 50], testAudio: true) == "refused"
            && lossOutcome(["testDeviceLossAfterMs": 700_000], testAudio: true) == "refused")
        check("device loss refuses booleans", lossOutcome(["testDeviceLossAfterMs": true], testAudio: true) == "refused")
        check("device loss refuses strings", lossOutcome(["testDeviceLossAfterMs": "1500"], testAudio: true) == "refused")

        // Configuration changes during a capture (protocol 5, row 876).
        func change(running: Bool = true, current: UInt32? = 67, capture: UInt32? = 67, alive: Bool = true, sameFormat: Bool = true) -> Bool {
            configurationChangeIsDeviceLoss(
                engineRunning: running, currentDevice: current, captureDevice: capture,
                deviceAlive: alive, formatUnchanged: sameFormat
            )
        }
        check("config change: the chosen device's own switch echo is not a loss", change() == false)
        check("config change: the engine stopped itself", change(running: false) == true)
        check("config change: the input moved to another device", change(current: 41) == true)
        check("config change: the input unit reports no device", change(current: nil) == true)
        check("config change: unknown capture device", change(capture: nil) == true)
        check("config change: the device is no longer alive", change(alive: false) == true)
        check("config change: the input format changed under the tap", change(sameFormat: false) == true)

        // Protocol 6: hardware voice processing flag & param, SpeechDetector activity event, punctuation strip.
        check("protocol version 6", voiceProtocolVersion == 6)
        check("voice processing CLI flag on", enablesVoiceProcessing(["orvlet-voice", "--voice-processing"]))
        check("voice processing CLI flag off by default", !enablesVoiceProcessing(["orvlet-voice"]))
        check("voice processing param default false", (try? voiceProcessingParam([:], defaultValue: false)) == false)
        check("voice processing param default true", (try? voiceProcessingParam([:], defaultValue: true)) == true)
        check("voice processing param override true", (try? voiceProcessingParam(["voiceProcessing": true], defaultValue: false)) == true)
        check("voice processing param override false", (try? voiceProcessingParam(["voiceProcessing": false], defaultValue: true)) == false)
        check("voice processing param rejects string", (try? voiceProcessingParam(["voiceProcessing": "yes"], defaultValue: false)) == nil)
        let vpStart = startResult(resolvedLanguage: "en-GB", input: "default", vocabularyTerms: 2, voiceProcessing: true)
        check("start result carries voiceProcessing", vpStart["voiceProcessing"] as? Bool == true && vpStart["resolvedLanguage"] as? String == "en-GB")
        let vadLine = object(activityEventLine(session: "s", speaking: true, source: "speechDetector", atMs: 123.45))
        check("activity event fields", vadLine?["event"] as? String == "activity"
            && vadLine?["speaking"] as? Bool == true
            && vadLine?["source"] as? String == "speechDetector"
            && vadLine?["atMs"] as? Double == 123.5)
        check("strip punctuation keeps decimals and apostrophes",
            stripSpeechTranscriberPunctuation("Hello, don't pay 3.14 today!") == "Hello don't pay 3.14 today")

        if failures.isEmpty {
            print("All voice protocol tests passed.")
            exit(0)
        }
        print("\(failures.count) failed: \(failures.joined(separator: ", "))")
        exit(1)
    }
}
