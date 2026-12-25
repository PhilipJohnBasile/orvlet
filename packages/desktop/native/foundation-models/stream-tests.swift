import Foundation

/// Deterministic tests for the native snapshot-to-delta contract. Run with:
/// swiftc -O -parse-as-library SnapshotTextDelta.swift RepetitionGuard.swift stream-tests.swift -o /tmp/stream-tests
/// /tmp/stream-tests
@main struct StreamTests {
    static func main() throws {
        var failures: [String] = []
        func check(_ name: String, _ condition: Bool) {
            print(condition ? "[OK] \(name)" : "[FAIL] \(name)")
            if !condition { failures.append(name) }
        }
        func deltas(_ snapshots: [String]) throws -> [String] {
            var state = SnapshotTextDelta()
            return try snapshots.compactMap { try state.consume($0) }
        }
        func rejects(_ state: inout SnapshotTextDelta, _ snapshot: String) -> Bool {
            do {
                _ = try state.consume(snapshot)
                return false
            } catch SnapshotTextDelta.Failure.rewrittenPrefix {
                return true
            } catch {
                return false
            }
        }

        let cumulative = try deltas(["", "Orv", "Orvlet is", "Orvlet is ready."])
        check("cumulative snapshots emit only each new suffix", cumulative == ["Orv", "let is", " ready."])
        check("wire deltas reconstruct the final snapshot once", cumulative.joined() == "Orvlet is ready.")
        check("empty snapshots emit nothing", try deltas(["", "", ""]).isEmpty)
        check("duplicate snapshots emit nothing", try deltas(["Orvlet", "Orvlet", "Orvlet"]) == ["Orvlet"])
        check("generation continues after duplicates", try deltas(["O", "O", "Orvlet", "Orvlet", "Orvlet!"]) == ["O", "rvlet", "!"])

        let combining = try deltas(["e", "e\u{301}", "e\u{301}clair"])
        check("combining mark appended to a grapheme is retained", combining == ["e", "\u{301}", "clair"])
        let emoji = try deltas(["👩", "👩‍", "👩‍💻", "👩‍💻 works"])
        check("emoji joiners and appended scalars are retained", emoji.joined() == "👩‍💻 works")
        check("non-ASCII text streams without byte corruption", try deltas(["α", "αβ", "αβγ"]).joined() == "αβγ")

        var accepted = SnapshotTextDelta()
        _ = try accepted.consume("Orvlet")
        check("shortened snapshot is rejected", rejects(&accepted, "Orv"))
        check("rewritten snapshot is rejected", rejects(&accepted, "Other"))
        check("empty snapshot after emitted text is rejected", rejects(&accepted, ""))
        check("rejection does not alter accepted prefix", try accepted.consume("Orvlet works") == " works")
        var normalized = SnapshotTextDelta()
        _ = try normalized.consume("e\u{301}")
        check("canonical equivalence cannot rewrite delivered bytes", rejects(&normalized, "é"))

        var first = SnapshotTextDelta()
        var second = SnapshotTextDelta()
        _ = try first.consume("First")
        check("request prefixes are independent", try second.consume("Second") == "Second")
        check("first request retains its own prefix", try first.consume("First request") == " request")

        let sentence = "The quick brown fox jumps over the lazy dog and keeps walking through the field."
        var state = SnapshotTextDelta()
        var guardState = RepetitionGuard()
        var acceptedSentence = ""
        var repeated = false
        var snapshot = ""
        for character in sentence {
            snapshot.append(character)
            // Duplicate framework snapshots must not amplify the generated text.
            for _ in 0..<4 {
                if let delta = try state.consume(snapshot) {
                    acceptedSentence += delta
                    repeated = guardState.observe(delta) || repeated
                }
            }
        }
        check("ordinary cumulative output does not trip repetition guard", !repeated)
        check("guard sees each generated character once", acceptedSentence == sentence)

        var loopState = SnapshotTextDelta()
        var loopGuard = RepetitionGuard()
        var loopDetected = false
        for count in 1...8 {
            if let delta = try loopState.consume(String(repeating: "banana ", count: count)),
               loopGuard.observe(delta) {
                loopDetected = true
                break
            }
        }
        check("genuine generated repetition still stops", loopDetected)

        print(failures.isEmpty ? "all stream checks passed" : "\(failures.count) stream check(s) failed")
        exit(failures.isEmpty ? 0 : 1)
    }
}
