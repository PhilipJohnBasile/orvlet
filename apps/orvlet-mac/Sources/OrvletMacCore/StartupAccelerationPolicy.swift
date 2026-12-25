import Foundation

/// Startup acceleration and WebKit cache policy for OrvletMac (MAC-20 / MAC-21).
public enum StartupAccelerationPolicy {
    /// Environment override allowing opt-in fallback to legacy WKWebView Quick Entry.
    public static let legacyQuickEntryEnvKey = "ORVLET_MAC_QUICK_ENTRY_WEBVIEW"

    /// One-time `/?login=<code>` bootstrap URLs MUST bypass cache so spent codes are never cached;
    /// normal workbench and auxiliary navigations use HTTP protocol caching so immutable hashed
    /// `/assets/*` bundles stay resident in WebKit's memory cache.
    public static func isOneTimeLoginURL(_ url: URL) -> Bool {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems else {
            return false
        }
        return items.contains { $0.name == "login" && !($0.value ?? "").isEmpty }
    }

    public static func requestCachePolicy(for url: URL) -> URLRequest.CachePolicy {
        isOneTimeLoginURL(url) ? .reloadIgnoringLocalCacheData : .useProtocolCachePolicy
    }

    public static func buildInitialRequest(for url: URL) -> URLRequest {
        URLRequest(url: url, cachePolicy: requestCachePolicy(for: url))
    }

    /// Pure-SwiftUI Quick Entry is enabled by default (zero WKWebView spawn, <16 ms open).
    public static func shouldUseNativeQuickEntry(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> Bool {
        environment[legacyQuickEntryEnvKey]?.trimmingCharacters(in: .whitespacesAndNewlines) != "1"
    }
}
