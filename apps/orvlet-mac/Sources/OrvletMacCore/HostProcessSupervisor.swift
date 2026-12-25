import CryptoKit
import Darwin
import Foundation
import Security

public struct HostCredentials: Sendable {
    let authToken: String
    let loginCode: String

    public init() throws {
        authToken = try Self.randomHex()
        loginCode = try Self.randomHex()
    }

    var stdin: Data { Data("\(authToken) \(loginCode)\n".utf8) }

    var sessionCookieValue: String {
        // packages/server/src/http.ts derives a browser-scoped token before installing login.
        let key = SymmetricKey(data: Data(authToken.utf8))
        let digest = HMAC<SHA256>.authenticationCode(for: Data("orvlet:web-session:v1".utf8), using: key)
        return Data(digest).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func randomHex() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, $0.count, $0.baseAddress!) }
        guard status == errSecSuccess else { throw HostProcessError.randomnessUnavailable }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }
}

public enum HostProcessError: Error {
    case randomnessUnavailable, alreadyStarted
}

public struct HostLaunchConfiguration: Sendable {
    public let node: URL
    public let serverEntry: URL
    public let webRoot: URL
    public let agentEntry: URL
    public let workspace: URL
    public let storageRoot: URL

    public init(node: URL, serverEntry: URL, webRoot: URL, agentEntry: URL, workspace: URL, storageRoot: URL) {
        self.node = node
        self.serverEntry = serverEntry
        self.webRoot = webRoot
        self.agentEntry = agentEntry
        self.workspace = workspace
        self.storageRoot = storageRoot
    }

    var arguments: [String] { [serverEntry.path] }

    func environment(inheriting inherited: [String: String]) throws -> [String: String] {
        let agentArguments = try JSONEncoder().encode([agentEntry.path, "app-server", "--stdio"])
        var child = inherited.filter { ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_CTYPE"].contains($0.key) }
        child["PATH"] = node.deletingLastPathComponent().path + ":/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin"
        child["PORT"] = "0"
        child["ORVLET_SERVER_HOST"] = "127.0.0.1"
        child["ORVLET_SERVER_AUTH_TOKEN_STDIN"] = "1"
        child["ORVLET_MAC_NATIVE_HOST"] = "1"
        child["ORVLET_WEB_STATIC_ROOT"] = webRoot.path
        child["ORVLET_SERVER_WORKSPACE"] = workspace.path
        child["ORVLET_DATA_BASE_DIR"] = storageRoot.path
        let orvletStorageDir = storageRoot.appending(path: ".orvlet")
        child["ORVLET_STORAGE_DIR"] = orvletStorageDir.path
        // MAC-25: Enable Node 26 V8 bytecode compile cache for warm Local Host & agent boots
        // unless the user explicitly configured or disabled NODE_COMPILE_CACHE.
        if inherited["NODE_COMPILE_CACHE"] == nil && inherited["NODE_DISABLE_COMPILE_CACHE"] == nil {
            child["NODE_COMPILE_CACHE"] = orvletStorageDir
                .appending(path: "cache/node-compile-cache")
                .path
        }
        child["ORVLET_AGENT_SERVER_COMMAND"] = node.path
        child["ORVLET_AGENT_SERVER_ARGS_JSON"] = String(decoding: agentArguments, as: UTF8.self)
        for (key, value) in MacHardwareAccelerationProfile.current().engineEnvironmentDefaults() {
            child[key] = value
        }
        return child
    }
}

public struct HostEndpoint: Sendable {
    public let origin: LoopbackOrigin
    public let loginURL: URL
    private let sessionCookieValue: String

    init(origin: LoopbackOrigin, credentials: HostCredentials) {
        self.origin = origin
        loginURL = origin.loginURL(code: credentials.loginCode)
        sessionCookieValue = credentials.sessionCookieValue
    }

    public func authenticates(_ cookie: HTTPCookie) -> Bool {
        cookie.name == "orvlet_lite_token" && cookie.domain == "127.0.0.1" && cookie.path == "/"
            && cookie.isHTTPOnly && cookie.value == sessionCookieValue
    }
}

public enum HostProcessEvent: Sendable {
    case ready(HostEndpoint)
    case exited
}

public struct HostReadinessParser: Sendable {
    private var line = Data()
    private var discardingLine = false
    private var foundReady = false

    public init() {}

    public mutating func consume(_ bytes: Data, processID: Int32) -> LoopbackOrigin? {
        guard !foundReady else { return nil }
        for byte in bytes {
            if byte == 10 {
                defer {
                    line.removeAll(keepingCapacity: true)
                    discardingLine = false
                }
                if !discardingLine,
                   let origin = Self.parse(String(decoding: line, as: UTF8.self), processID: processID) {
                    foundReady = true
                    return origin
                }
            } else if !discardingLine {
                if line.count < 4096 {
                    line.append(byte)
                } else {
                    discardingLine = true
                }
            }
        }
        return nil
    }

    private static func parse(_ line: String, processID: Int32) -> LoopbackOrigin? {
        let fields = line.split(separator: "]", maxSplits: 3, omittingEmptySubsequences: false)
        guard fields.count == 4, fields[0].first == "[",
              fields[1] == " [pid:\(processID)", fields[2] == " [orvlet-server:http",
              let address = fields[3].trimmingCharacters(in: .whitespacesAndNewlines)
                .wholeMatch(of: /http:\/\/127\.0\.0\.1:([0-9]{1,5})/),
              let port = Int(address.1) else { return nil }
        return LoopbackOrigin(port: port)
    }
}

/// Main owns start and stop. The owned process drains output and reports readiness off Main.
@MainActor
public final class HostProcessSupervisor {
    private var run: HostProcessRun?

    public init() {}

    deinit { run?.stop() }

    public var isRunning: Bool { run?.process.isRunning == true }

    public func start(_ configuration: HostLaunchConfiguration) throws -> AsyncStream<HostProcessEvent> {
        guard run == nil else { throw HostProcessError.alreadyStarted }
        let credentials = try HostCredentials()
        let (events, continuation) = AsyncStream<HostProcessEvent>.makeStream(bufferingPolicy: .bufferingNewest(2))
        let child = HostProcessRun(credentials: credentials, events: continuation)
        try child.launch(configuration)
        run = child
        return events
    }

    public func stop() async {
        guard let child = run else { return }
        await Task.detached { child.stop() }.value
        if run === child { run = nil }
    }
}

// Foundation owns child reaping. The lock serializes both output parsing and stop callers.
private final class HostProcessRun: @unchecked Sendable {
    let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let stopLock = NSLock()
    private let readLock = NSLock()
    private let exited = DispatchSemaphore(value: 0)
    private let credentials: HostCredentials
    private let events: AsyncStream<HostProcessEvent>.Continuation
    private var parser = HostReadinessParser()

    init(credentials: HostCredentials, events: AsyncStream<HostProcessEvent>.Continuation) {
        self.credentials = credentials
        self.events = events
    }

    func launch(_ configuration: HostLaunchConfiguration) throws {
        process.executableURL = configuration.node
        process.arguments = configuration.arguments
        process.environment = try configuration.environment(inheriting: ProcessInfo.processInfo.environment)
        process.currentDirectoryURL = configuration.workspace
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        process.terminationHandler = { [events, exited] _ in
            exited.signal()
            events.yield(.exited)
            events.finish()
        }
        do {
            try process.run()
            output.fileHandleForReading.readabilityHandler = { [weak self] handle in self?.read(handle) }
            try input.fileHandleForWriting.write(contentsOf: credentials.stdin)
            try input.fileHandleForWriting.close()
        } catch {
            stop()
            throw error
        }
    }

    private func read(_ handle: FileHandle) {
        readLock.withLock {
            let data = handle.availableData
            guard !data.isEmpty else {
                handle.readabilityHandler = nil
                return
            }
            if let origin = parser.consume(data, processID: process.processIdentifier), process.isRunning {
                events.yield(.ready(HostEndpoint(origin: origin, credentials: credentials)))
            }
        }
    }

    func stop() {
        stopLock.withLock {
            if process.isRunning {
                process.terminate()
                if exited.wait(timeout: .now() + .seconds(1)) == .timedOut, process.isRunning {
                    kill(process.processIdentifier, SIGKILL)
                }
            }
            if process.processIdentifier > 0 { process.waitUntilExit() }
            output.fileHandleForReading.readabilityHandler = nil
            events.finish()
        }
    }
}
