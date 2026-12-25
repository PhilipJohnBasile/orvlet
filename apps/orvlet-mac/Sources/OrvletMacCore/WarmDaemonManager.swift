import Darwin
import Foundation

/// Persistent `--daemon` newline JSON-RPC helper manager for Orvlet's zero-GPU menu-bar companion
/// (specs/orvlet-menubar-companion.md). Isolates GPU inference into a separate helper process,
/// scrubs child env, auto-restarts on crashes, transparently falls back to one-shot execution,
/// and publishes live COLD / WARMING / WARM RESIDENT + TTFT ms snapshots.
public struct OrvletDaemonInferenceReply: Sendable, Equatable {
    public let text: String
    public let ttftMilliseconds: Double?
    public let warmState: OrvletWarmDaemonState

    public init(text: String, ttftMilliseconds: Double?, warmState: OrvletWarmDaemonState) {
        self.text = OrvletCompanionSecurityGuard.displayText(text)
        self.ttftMilliseconds = ttftMilliseconds
        self.warmState = warmState
    }
}

public actor OrvletWarmDaemonManager {
    public enum Failure: LocalizedError, Equatable, Sendable {
        case missingHelper
        case remoteError(String)
        case streamInterrupted
        case invalidReply

        public var errorDescription: String? {
            switch self {
            case .missingHelper: return "Companion helper executable not found."
            case .remoteError(let msg): return msg
            case .streamInterrupted: return "Warm resident daemon disconnected mid-stream."
            case .invalidReply: return "Companion helper returned an invalid response."
            }
        }
    }

    private struct SessionKey: Equatable, Sendable {
        let helperPath: String
        let modelDirectoryPath: String
        let useGPU: Bool
        let speculation: OrvletSpeculationMode
    }

    private let workingDirectory: URL
    private let helperExecutable: URL
    private let onSnapshot: (@Sendable (OrvletWarmEngineSnapshot) -> Void)?

    private var activeProcess: Process?
    private var activeStdin: FileHandle?
    private var activeStdout: FileHandle?
    private var activeKey: SessionKey?
    private var stdoutReadBuffer = Data()
    private var currentSnapshot = OrvletWarmEngineSnapshot()
    private var nextRequestID = 1
    private var hasCompletedDaemonTurn = false
    private var unsupportedDaemonPath: String?

    public init(
        workingDirectory: URL,
        helperExecutable: URL,
        onSnapshot: (@Sendable (OrvletWarmEngineSnapshot) -> Void)? = nil
    ) {
        self.workingDirectory = workingDirectory
        self.helperExecutable = helperExecutable
        self.onSnapshot = onSnapshot
    }

    public func snapshot() -> OrvletWarmEngineSnapshot { currentSnapshot }

    public func shutDown() {
        teardownProcess()
        if currentSnapshot.state != .cold {
            currentSnapshot.state = .cold
            onSnapshot?(currentSnapshot)
        }
    }

    public func generate(
        modelDirectory: URL,
        prompt: String,
        controls: OrvletComputeControls = .init(),
        tokenLimit: Int = 128,
        useGPU: Bool = false,
        stream: Bool = true,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        onToken: (@Sendable (String) -> Void)? = nil
    ) async throws -> OrvletDaemonInferenceReply {
        guard FileManager.default.isExecutableFile(atPath: helperExecutable.path) else {
            throw Failure.missingHelper
        }
        if unsupportedDaemonPath == helperExecutable.path {
            return try runOneShotFallback(
                modelDirectory: modelDirectory,
                prompt: prompt,
                controls: controls,
                useGPU: useGPU,
                environment: environment,
                onToken: onToken
            )
        }

        let key = SessionKey(
            helperPath: helperExecutable.path,
            modelDirectoryPath: modelDirectory.path,
            useGPU: useGPU,
            speculation: controls.speculation
        )

        for attempt in 1...2 {
            try ensureDaemonSession(key: key, controls: controls, environment: environment)
            let reqID = nextRequestID
            nextRequestID += 1
            let payload = controls.daemonRequestPayload(
                id: reqID,
                prompt: prompt,
                tokenLimit: tokenLimit,
                stream: stream
            )
            let reqData = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
            var line = reqData
            line.append(0x0A)

            let startNs = DispatchTime.now().uptimeNanoseconds
            do {
                try activeStdin?.write(contentsOf: line)
            } catch {
                teardownProcess()
                if attempt == 1 && hasCompletedDaemonTurn {
                    currentSnapshot.restartCount += 1
                    continue
                }
                unsupportedDaemonPath = helperExecutable.path
                return try runOneShotFallback(
                    modelDirectory: modelDirectory,
                    prompt: prompt,
                    controls: controls,
                    useGPU: useGPU,
                    environment: environment,
                    onToken: onToken
                )
            }

            guard let stdoutHandle = activeStdout else { throw Failure.streamInterrupted }
            let result = readDaemonTurn(
                from: stdoutHandle,
                startNs: startNs,
                onToken: onToken
            )
            switch result {
            case .completed(let text, let ttftMs):
                hasCompletedDaemonTurn = true
                currentSnapshot.state = .warmResident
                currentSnapshot.lastTTFTMilliseconds = ttftMs
                currentSnapshot.usingOneShotFallback = false
                onSnapshot?(currentSnapshot)
                return OrvletDaemonInferenceReply(
                    text: text,
                    ttftMilliseconds: ttftMs,
                    warmState: .warmResident
                )

            case .remoteError(let msg):
                hasCompletedDaemonTurn = true
                throw Failure.remoteError(msg)

            case .disconnected(let sawEvent, let emittedTokens):
                teardownProcess()
                if sawEvent { hasCompletedDaemonTurn = true }
                if !hasCompletedDaemonTurn {
                    unsupportedDaemonPath = helperExecutable.path
                    currentSnapshot.state = .cold
                    currentSnapshot.usingOneShotFallback = true
                    onSnapshot?(currentSnapshot)
                    return try runOneShotFallback(
                        modelDirectory: modelDirectory,
                        prompt: prompt,
                        controls: controls,
                        useGPU: useGPU,
                        environment: environment,
                        onToken: onToken
                    )
                }
                if !emittedTokens && attempt == 1 {
                    currentSnapshot.restartCount += 1
                    currentSnapshot.state = .warming
                    onSnapshot?(currentSnapshot)
                    continue
                }
                currentSnapshot.state = .cold
                onSnapshot?(currentSnapshot)
                throw Failure.streamInterrupted
            }
        }
        throw Failure.streamInterrupted
    }

    private enum TurnOutcome {
        case completed(text: String, ttftMs: Double)
        case remoteError(String)
        case disconnected(sawEvent: Bool, emittedTokens: Bool)
    }

    private func ensureDaemonSession(
        key: SessionKey,
        controls: OrvletComputeControls,
        environment: [String: String]
    ) throws {
        if let proc = activeProcess, proc.isRunning, activeKey == key { return }
        let wasCrashed = hasCompletedDaemonTurn && activeProcess != nil && activeProcess?.isRunning == false && activeKey == key
        teardownProcess()
        if wasCrashed { currentSnapshot.restartCount += 1 }
        currentSnapshot.state = .warming
        currentSnapshot.usingOneShotFallback = false
        onSnapshot?(currentSnapshot)

        let proc = Process()
        _ = Darwin.signal(SIGPIPE, SIG_IGN)
        proc.executableURL = helperExecutable
        proc.arguments = controls.daemonLaunchArguments(
            modelDirectoryPath: key.modelDirectoryPath,
            useGPU: key.useGPU
        )
        proc.currentDirectoryURL = workingDirectory
        proc.environment = OrvletCompanionSecurityGuard.scrubChildEnv(environment)
        let inPipe = Pipe()
        let outPipe = Pipe()
        proc.standardInput = inPipe
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.nullDevice
        try proc.run()
        activeProcess = proc
        activeStdin = inPipe.fileHandleForWriting
        activeStdout = outPipe.fileHandleForReading
        activeKey = key
    }

    private func readDaemonTurn(
        from handle: FileHandle,
        startNs: UInt64,
        onToken: (@Sendable (String) -> Void)?
    ) -> TurnOutcome {
        var collected = ""
        var ttftMs: Double?
        var sawEvent = false
        var emitted = false
        let fd = handle.fileDescriptor
        var rawBuf = [UInt8](repeating: 0, count: 4096)

        while true {
            while let newlineIdx = stdoutReadBuffer.firstIndex(of: 0x0A) {
                let lineData = Data(stdoutReadBuffer[..<newlineIdx])
                stdoutReadBuffer.removeSubrange(...newlineIdx)
                guard !lineData.isEmpty,
                      let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any]
                else { continue }
                sawEvent = true
                let event = obj["event"] as? String ?? ""
                if event == "ready" {
                    continue
                }
                if event == "token", let delta = obj["delta"] as? String {
                    if ttftMs == nil {
                        ttftMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
                    }
                    collected += delta
                    emitted = true
                    onToken?(delta)
                } else if event == "error" {
                    return .remoteError(obj["message"] as? String ?? "Daemon error")
                } else if event == "done" || obj["ok"] as? Bool == true {
                    let finalText = (obj["text"] as? String) ?? collected
                    let elapsed = ttftMs ?? (Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0)
                    return .completed(text: finalText, ttftMs: elapsed)
                }
            }

            let n = Darwin.read(fd, &rawBuf, rawBuf.count)
            if n <= 0 {
                return .disconnected(sawEvent: sawEvent, emittedTokens: emitted)
            }
            stdoutReadBuffer.append(contentsOf: rawBuf[..<n])
        }
    }

    private func runOneShotFallback(
        modelDirectory: URL,
        prompt: String,
        controls: OrvletComputeControls,
        useGPU: Bool,
        environment: [String: String],
        onToken: (@Sendable (String) -> Void)?
    ) throws -> OrvletDaemonInferenceReply {
        let proc = Process()
        _ = Darwin.signal(SIGPIPE, SIG_IGN)
        proc.executableURL = helperExecutable
        proc.arguments = controls.oneShotArguments(
            modelDirectoryPath: modelDirectory.path,
            prompt: prompt,
            useGPU: useGPU
        )
        proc.currentDirectoryURL = workingDirectory
        proc.environment = OrvletCompanionSecurityGuard.scrubChildEnv(environment)
        let outPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.nullDevice
        let startNs = DispatchTime.now().uptimeNanoseconds
        try proc.run()
        let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        let elapsedMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0

        guard proc.terminationStatus == 0,
              let obj = try? JSONSerialization.jsonObject(with: outData) as? [String: Any],
              let text = obj["text"] as? String
        else { throw Failure.invalidReply }
        if !text.isEmpty { onToken?(text) }
        return OrvletDaemonInferenceReply(text: text, ttftMilliseconds: elapsedMs, warmState: .cold)
    }

    private func teardownProcess() {
        stdoutReadBuffer.removeAll(keepingCapacity: false)
        try? activeStdin?.close()
        activeStdin = nil
        activeStdout = nil
        if let proc = activeProcess, proc.isRunning {
            proc.terminate()
            let pid = proc.processIdentifier
            if pid > 1 { Darwin.kill(pid, SIGKILL) }
        }
        activeProcess = nil
        activeKey = nil
    }
}
