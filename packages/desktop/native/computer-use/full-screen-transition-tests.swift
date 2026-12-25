import Foundation

/// Focused tests for the helper's bounded full-screen state confirmation.
/// Run with:
///   swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift full-screen-transition-tests.swift -o /tmp/orvlet-full-screen-transition-tests && /tmp/orvlet-full-screen-transition-tests
@main struct FullScreenTransitionTests {
    static func main() async {
        var failures: [String] = []

        func check(_ name: String, _ condition: Bool) {
            print(condition ? "[OK] \(name)" : "[FAIL] \(name)")
            if !condition { failures.append(name) }
        }

        var reads = [true]
        var readIndex = 0
        var sleeps: [UInt64] = []
        do {
            let state = try await waitForFullScreenTransition(
                requested: true,
                pollCount: 4,
                pollIntervalNanoseconds: 100,
                readState: {
                    defer { readIndex += 1 }
                    return reads[min(readIndex, reads.count - 1)]
                },
                sleep: { sleeps.append($0) }
            )
            check("already observed requested state succeeds without waiting", state && sleeps.isEmpty)
        } catch {
            check("already observed requested state succeeds without waiting", false)
        }

        reads = [false, false, true]
        readIndex = 0
        sleeps = []
        do {
            let state = try await waitForFullScreenTransition(
                requested: true,
                pollCount: 4,
                pollIntervalNanoseconds: 100,
                readState: {
                    defer { readIndex += 1 }
                    return reads[min(readIndex, reads.count - 1)]
                },
                sleep: { sleeps.append($0) }
            )
            check("delayed transition succeeds only after observation", state && readIndex == 3 && sleeps == [100, 100])
        } catch {
            check("delayed transition succeeds only after observation", false)
        }

        reads = [true, false]
        readIndex = 0
        do {
            let state = try await waitForFullScreenTransition(
                requested: false,
                pollCount: 3,
                pollIntervalNanoseconds: 100,
                readState: {
                    defer { readIndex += 1 }
                    return reads[min(readIndex, reads.count - 1)]
                },
                sleep: { _ in }
            )
            check("leaving full screen succeeds only after windowed state is observed", !state && readIndex == 2)
        } catch {
            check("leaving full screen succeeds only after windowed state is observed", false)
        }

        reads = [false, false, false]
        readIndex = 0
        do {
            _ = try await waitForFullScreenTransition(
                requested: true,
                pollCount: 3,
                pollIntervalNanoseconds: 100,
                readState: {
                    defer { readIndex += 1 }
                    return reads[min(readIndex, reads.count - 1)]
                },
                sleep: { _ in }
            )
            check("opposite observed state times out instead of returning success", false)
        } catch let error as HelperError {
            check("opposite observed state times out instead of returning success", error.code == "full_screen_transition_timeout")
        } catch {
            check("opposite observed state times out instead of returning success", false)
        }

        readIndex = 0
        do {
            _ = try await waitForFullScreenTransition(
                requested: true,
                pollCount: 3,
                pollIntervalNanoseconds: 100,
                readState: {
                    readIndex += 1
                    return nil
                },
                sleep: { _ in }
            )
            check("unreadable state fails instead of assuming the requested state", false)
        } catch let error as HelperError {
            check("unreadable state fails instead of assuming the requested state", error.code == "full_screen_state_unavailable")
        } catch {
            check("unreadable state fails instead of assuming the requested state", false)
        }

        exit(failures.isEmpty ? 0 : 1)
    }
}
