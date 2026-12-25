import Foundation

public struct LoopbackOrigin: Equatable, Sendable {
    public let port: Int

    public init?(port: Int) {
        guard (1...65535).contains(port) else { return nil }
        self.port = port
    }

    public var url: URL { URL(string: "http://127.0.0.1:\(port)/")! }

    public func matches(scheme: String, host: String, port: Int) -> Bool {
        scheme == "http" && host == "127.0.0.1" && port == self.port
    }

    public func contains(_ url: URL) -> Bool {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.user == nil, parts.password == nil else { return false }
        return matches(scheme: parts.scheme ?? "", host: parts.host ?? "", port: parts.port ?? 80)
    }

    public func containsSameOriginBlob(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "blob" else { return false }
        let raw = String(url.absoluteString.dropFirst("blob:".count))
        guard let inner = URL(string: raw) else { return false }
        return contains(inner)
    }

    public func allowsNavigationSource(
        isMainFrame: Bool,
        securityScheme: String,
        securityHost: String,
        securityPort: Int,
        frameURL: URL?
    ) -> Bool {
        guard let frameURL else { return false }
        if isMainFrame {
            return matches(scheme: securityScheme, host: securityHost, port: securityPort)
                && contains(frameURL)
        }
        if containsSameOriginBlob(frameURL) {
            return securityScheme.isEmpty
                || securityScheme.lowercased() == "blob"
                || matches(scheme: securityScheme, host: securityHost, port: securityPort)
        }
        return matches(scheme: securityScheme, host: securityHost, port: securityPort)
            && contains(frameURL)
    }

    public func loginURL(code: String) -> URL {
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        parts.queryItems = [URLQueryItem(name: "login", value: code)]
        return parts.url!
    }
}

public enum NavigationPolicy {
    public enum Decision: Equatable {
        case allow, openExternally, cancel
    }

    public static func decide(
        _ url: URL,
        origin: LoopbackOrigin,
        isMainFrame: Bool,
        isUserActivated: Bool
    ) -> Decision {
        if origin.contains(url) { return .allow }
        if !isMainFrame && origin.containsSameOriginBlob(url) { return .allow }
        guard isUserActivated, let external = externalURL(url.absoluteString) else { return .cancel }
        if !isMainFrame {
            guard let scheme = external.scheme?.lowercased(),
                  ["http", "https", "mailto"].contains(scheme) else { return .cancel }
        }
        return .openExternally
    }

    public static func externalURL(_ raw: String) -> URL? {
        guard BridgeValue.isText(raw, maxLength: 8192),
              raw == raw.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.contains("\\"),
              let parts = URLComponents(string: raw),
              parts.user == nil, parts.password == nil,
              let url = parts.url else { return nil }
        switch parts.scheme?.lowercased() {
        case "http", "https":
            guard let host = parts.host, !host.isEmpty else { return nil }
        case "mailto", "maps":
            guard !parts.path.isEmpty || parts.host != nil || parts.query != nil else { return nil }
        default:
            return nil
        }
        return url
    }
}
