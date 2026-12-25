import Foundation

/// Unit tests for the Spotlight helper protocol with the in-memory index. Run with:
///   swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift protocol-tests.swift -o /tmp/spotlight-tests && /tmp/spotlight-tests
///
/// Core Spotlight itself is never written by these tests.

@main struct ProtocolTests {
    static func main() {
        var failures: [String] = []

        func check(_ name: String, _ condition: Bool) {
            print(condition ? "[OK] \(name)" : "[FAIL] \(name)")
            if !condition { failures.append(name) }
        }

        let memory = MemorySpotlightIndex()
        let added = handleSpotlightLine(
            #"{"op":"index","items":[{"id":"orvlet-task:a1","title":"Fix login","projectName":"app","updatedAt":1700000000000,"expiresInDays":30},{"id":"orvlet-task:b2","title":"Write docs","projectName":"lib"}]}"#,
            index: memory
        )
        check("index answers ok", added == #"{"ok":true}"#)
        check("two items indexed", memory.items.count == 2)
        check("title kept", memory.items["orvlet-task:a1"]?.title == "Fix login")
        check("date converted", memory.items["orvlet-task:a1"]?.updatedAt == Date(timeIntervalSince1970: 1_700_000_000))
        check("default lifetime", memory.items["orvlet-task:b2"]?.expiresInDays == 30)

        let removed = handleSpotlightLine(#"{"op":"delete","ids":["orvlet-task:a1"]}"#, index: memory)
        check("delete answers ok", removed == #"{"ok":true}"#)
        check("item removed", memory.items["orvlet-task:a1"] == nil && memory.items.count == 1)

        let foreign = handleSpotlightLine(#"{"op":"delete","ids":["com.other.app:1"]}"#, index: memory)
        check("foreign id refused", foreign.contains(#""ok":false"#))
        check("foreign delete changed nothing", memory.items.count == 1)

        let badIndex = handleSpotlightLine(#"{"op":"index","items":[{"id":"x","title":"t"}]}"#, index: memory)
        check("index of a non-Orvlet id refused", badIndex.contains(#""ok":false"#) && memory.items.count == 1)

        let traversal = handleSpotlightLine(#"{"op":"delete","ids":["orvlet-task:../x"]}"#, index: memory)
        check("odd characters refused", traversal.contains(#""ok":false"#))

        let all = handleSpotlightLine(#"{"op":"deleteAll"}"#, index: memory)
        check("deleteAll answers ok", all == #"{"ok":true}"#)
        check("deleteAll empties the Orvlet domain", memory.items.isEmpty)
        check("deleteAll names the domain", memory.operations.last == "deleteDomain app.orvlet.tasks")

        check("garbage refused", handleSpotlightLine("not json", index: memory).contains(#""ok":false"#))
        check("unknown op refused", handleSpotlightLine(#"{"op":"reindexEverything"}"#, index: memory).contains(#""ok":false"#))

        let tooMany = (0..<201).map { #"{"id":"orvlet-task:t\#($0)","title":"t"}"# }.joined(separator: ",")
        check("too many items refused", handleSpotlightLine(#"{"op":"index","items":[\#(tooMany)]}"#, index: memory).contains(#""ok":false"#))

        let long = String(repeating: "x", count: 900)
        _ = handleSpotlightLine(#"{"op":"index","items":[{"id":"orvlet-task:long","title":"\#(long)","expiresInDays":9999}]}"#, index: memory)
        check("title capped", memory.items["orvlet-task:long"]?.title.count == spotlightMaxTitleLength)
        check("lifetime capped", memory.items["orvlet-task:long"]?.expiresInDays == 365)

        let scoped = MemorySpotlightIndex()
        let item = #"{"id":"orvlet-artifact:note","title":"Preview","thumbnailBase64":"AQID"}"#
        check("private items require opt-in", handleSpotlightLine(
            #"{"op":"index","scope":"artifacts","items":[\#(item)]}"#, index: scoped).contains(#""ok":false"#))
        check("number is not opt-in", handleSpotlightLine(
            #"{"op":"index","scope":"artifacts","optIn":1,"items":[\#(item)]}"#, index: scoped).contains(#""ok":false"#))
        check("scoped thumbnail stays with the item", handleSpotlightLine(
            #"{"op":"index","scope":"artifacts","optIn":true,"items":[\#(item)]}"#, index: scoped) == #"{"ok":true}"#
            && scoped.items["orvlet-artifact:note"]?.thumbnail == Data([1, 2, 3]))
        check("mixed scope items fail closed", handleSpotlightLine(
            #"{"op":"index","scope":"meetingNotes","optIn":true,"items":[\#(item)]}"#, index: scoped).contains(#""ok":false"#))
        check("unknown scopes fail closed", handleSpotlightLine(
            #"{"op":"deleteAll","scope":"unrelated"}"#, index: scoped).contains(#""ok":false"#))
        _ = handleSpotlightLine(#"{"op":"deleteAll"}"#, index: scoped)
        check("legacy removal leaves other scopes", scoped.items.count == 1)
        _ = handleSpotlightLine(#"{"op":"deleteAll","scope":"artifacts"}"#, index: scoped)
        check("scoped removal needs no opt-in", scoped.items.isEmpty &&
            scoped.operations.last == "deleteDomain app.orvlet.artifacts")

        if failures.isEmpty {
            print("All Spotlight protocol tests passed.")
            exit(0)
        }
        print("\(failures.count) failed: \(failures.joined(separator: ", "))")
        exit(1)
    }
}
