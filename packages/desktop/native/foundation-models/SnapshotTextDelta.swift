/// Converts cumulative framework snapshots to append-only content deltas.
struct SnapshotTextDelta {
    enum Failure: Error {
        case rewrittenPrefix
    }

    private var emittedText = ""

    /// A rewritten prefix cannot be repaired once a client has consumed it.
    /// Keep the accepted state intact on failure and let the request end with an error.
    mutating func consume(_ snapshot: String) throws -> String? {
        let previous = emittedText.utf8
        let current = snapshot.utf8
        guard current.starts(with: previous) else {
            throw Failure.rewrittenPrefix
        }
        let suffix = current.dropFirst(previous.count)
        guard !suffix.isEmpty else { return nil }
        // UTF-8 comparison also accepts a combining mark appended to the last
        // grapheme; Character-based prefix checks would reject that valid update.
        let delta = String(decoding: suffix, as: UTF8.self)
        emittedText = snapshot
        return delta
    }
}
