import Foundation
@testable import OrvletMacCore
import Testing

@Test func hostSecretsAreIndependentAndSentOnlyOnStdin() throws {
    let credentials = try HostCredentials()
    let other = try HostCredentials()
    let secrets = String(decoding: credentials.stdin, as: UTF8.self)
    #expect(secrets == "\(credentials.authToken) \(credentials.loginCode)\n")
    #expect(credentials.authToken != credentials.loginCode)
    #expect(credentials.authToken != other.authToken)
    for secret in [credentials.authToken, credentials.loginCode] {
        #expect(secret.wholeMatch(of: /[0-9a-f]{64}/) != nil)
    }

    let root = URL(fileURLWithPath: "/tmp/orvlet")
    let configuration = configuration(in: root, using: URL(fileURLWithPath: "/usr/local/bin/node"))
    let environment = try configuration.environment(inheriting: [
        "HOME": "/tmp/user", "PORT": "9010", "HOST": "0.0.0.0",
        "ORVLET_SERVER_AUTH_TOKEN": credentials.authToken, "NODE_OPTIONS": credentials.loginCode,
    ])
    #expect(environment["PORT"] == "0")
    #expect(environment["ORVLET_SERVER_HOST"] == "127.0.0.1")
    #expect(environment["ORVLET_SERVER_AUTH_TOKEN_STDIN"] == "1")
    #expect(environment["ORVLET_MAC_NATIVE_HOST"] == "1")
    #expect(environment["ORVLET_DATA_BASE_DIR"] == root.path)
    #expect(environment["ORVLET_STORAGE_DIR"] == root.appending(path: ".orvlet").path)
    #expect(environment["HOME"] == "/tmp/user")
    #expect(environment["HOST"] == nil)
    let visible = (Array(environment.values) + configuration.arguments).joined(separator: "\n")
    #expect(!visible.contains(credentials.authToken))
    #expect(!visible.contains(credentials.loginCode))
}

@Test func startupParserRejectsFalsePrefixesAndWaitsForCompleteReadinessLine() throws {
    var parser = HostReadinessParser()
    let pid: Int32 = 1234
    let rejected = [
        "http://127.0.0.1:12345",
        "[time] [pid:1234] [tool] http://127.0.0.1:12345",
        "[time] [pid:1111] [orvlet-server:http] http://127.0.0.1:12345",
        "[time] [pid:1234] [orvlet-server:http] http://127.0.0.1:0",
        "[time] [pid:1234] [orvlet-server:http] http://127.0.0.1:65536",
        "[time] [pid:1234] [orvlet-server:http] http://localhost:12345",
        "[time] [pid:1234] [orvlet-server:http] http://127.0.0.1:12345/?login=code",
        String(repeating: "a", count: 4097) + "[time] [pid:1234] [orvlet-server:http] http://127.0.0.1:12345",
    ]
    for line in rejected {
        #expect(parser.consume(Data((line + "\n").utf8), processID: pid) == nil)
    }
    #expect(parser.consume(Data("[time] [pid:1234] [orvlet-server:http] http://127.".utf8), processID: pid) == nil)
    let ready = parser.consume(Data("0.0.1:24680\r\n".utf8), processID: pid)
    let origin = try #require(ready)
    #expect(origin.port == 24680)
    #expect(parser.consume(Data("[time] [pid:1234] [orvlet-server:http] http://127.0.0.1:11111\n".utf8), processID: pid) == nil)
}

@Test func endpointUsesServerLoginAndAuthenticatesOnlyItsHttpOnlyCookie() throws {
    let credentials = try HostCredentials()
    let origin = try #require(LoopbackOrigin(port: 24680))
    let endpoint = HostEndpoint(origin: origin, credentials: credentials)
    #expect(endpoint.loginURL.absoluteString == "http://127.0.0.1:24680/?login=\(credentials.loginCode)")
    #expect(!endpoint.loginURL.absoluteString.contains(credentials.authToken))
    let header = "orvlet_lite_token=\(credentials.sessionCookieValue); Path=/"
    for (value, expected) in [
        (header + "; HttpOnly", true), (header, false),
        ("orvlet_lite_token=wrong; Path=/; HttpOnly", false),
        ("unrelated=\(credentials.sessionCookieValue); Path=/; HttpOnly", false),
        ("orvlet_lite_token=\(credentials.sessionCookieValue); Path=/other; HttpOnly", false),
    ] {
        let cookie = try #require(HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": value], for: origin.url).first)
        #expect(endpoint.authenticates(cookie) == expected)
    }
}

@Test @MainActor func supervisorReapsAChildThatIgnoresSIGTERM() async throws {
    let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }
    let launch = configuration(in: root, using: URL(fileURLWithPath: "/bin/sh"))
    try """
    IFS=' ' read -r token code
    test "${#token}" -eq 64 && test "${#code}" -eq 64 || exit 1
    test "$PORT" = 0 && test "$ORVLET_SERVER_HOST" = 127.0.0.1 || exit 2
    test -z "$ORVLET_SERVER_AUTH_TOKEN" || exit 3
    trap '' TERM
    printf '[time] [pid:%s] [orvlet-server:http] http://127.0.0.1:24680\\n' "$$"
    exec /bin/sleep 15
    """.write(to: launch.serverEntry, atomically: true, encoding: .utf8)
    let supervisor = HostProcessSupervisor()
    let stream = try supervisor.start(launch)
    var iterator = stream.makeAsyncIterator()
    let first = await iterator.next()
    await supervisor.stop()
    guard case .ready(let endpoint) = first else {
        Issue.record("The fixture did not emit a readiness event.")
        return
    }
    #expect(endpoint.origin.port == 24680)
    #expect(!supervisor.isRunning)
}

@Test func localTelemetrySamplesThisMac() {
    let probe = MacSystemTelemetry.sample()
    #expect(probe.physicalMemoryBytes > 0)
    #expect(probe.availableMemoryBytes > 0)
    #expect(probe.availableMemoryBytes <= probe.physicalMemoryBytes)
    #expect(probe.activeProcessorCount > 0)
    #expect(["nominal", "fair", "serious", "critical", "unknown"].contains(probe.thermalState))
    #expect(probe.hardwareProfile.wiredMemoryBudgetBytes > 0)
    #expect(probe.hardwareProfile.residencyRefreshIntervalMs == 1000)
    let monitor = MacMemoryPressureMonitor { _ in }
    withExtendedLifetime(monitor) {}
}

@Test func appleSiliconProfileTunesM5Max128GBAndM1Baselines() throws {
    let gib: UInt64 = 1 << 30
    let m5Max = MacHardwareAccelerationProfile.resolve(brandString: "Apple M5 Max", physicalMemoryBytes: 128 * gib)
    #expect(m5Max.chipGeneration == "m5")
    #expect(m5Max.chipTier == "max")
    #expect(m5Max.isM5Max128GBFlagship)
    #expect(m5Max.wiredMemoryBudgetBytes == 96 * gib)
    #expect(m5Max.primaryModelBudgetBytes == 72 * gib)
    #expect(m5Max.fimSidecarBudgetBytes == 4 * gib)
    #expect(m5Max.warmKvCacheRamBytes == 16 * gib)
    #expect(m5Max.enableMetalIO)
    #expect(m5Max.enableApple10NAX)
    #expect(m5Max.enablePromptCacheInRAM)
    #expect(m5Max.prefillChunkSize == 1024)
    #expect(m5Max.maxSpeculativeDraftTokens == 6)

    let m1Base = MacHardwareAccelerationProfile.resolve(brandString: "Apple M1", physicalMemoryBytes: 16 * gib)
    #expect(m1Base.chipGeneration == "m1")
    #expect(m1Base.chipTier == "base")
    #expect(!m1Base.isM5Max128GBFlagship)
    #expect(!m1Base.enableMetalIO)
    #expect(!m1Base.enableApple10NAX)
    #expect(!m1Base.enablePromptCacheInRAM)
    #expect(m1Base.prefillChunkSize == 256)

    let env = try configuration(
        in: URL(fileURLWithPath: "/tmp/orvlet"),
        using: URL(fileURLWithPath: "/usr/local/bin/node")
    ).environment(inheriting: ["HOME": "/tmp/user"])
    #expect(env["MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"] == "1000")
    #expect(env["ORVLET_ENGINE_WIRED_LIMIT_BYTES"] != nil)
    #expect(env["ORVLET_ENGINE_METAL_IO"] == "0" || env["ORVLET_ENGINE_METAL_IO"] == "1")
}

private func configuration(in root: URL, using node: URL) -> HostLaunchConfiguration {
    HostLaunchConfiguration(
        node: node, serverEntry: root.appending(path: "server.js"), webRoot: root.appending(path: "web"),
        agentEntry: root.appending(path: "agent.cjs"), workspace: root, storageRoot: root
    )
}
