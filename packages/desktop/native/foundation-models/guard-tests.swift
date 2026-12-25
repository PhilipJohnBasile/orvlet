import Foundation

/// Unit tests for the repetition guard. Run with:
///   swiftc -O -parse-as-library -target arm64-apple-macos27.0 RepetitionGuard.swift guard-tests.swift -o /tmp/guard-tests && /tmp/guard-tests
///
/// The guard is tested directly because no prompt reproduced a model loop on demand during
/// qualification, so the logic is verified here and its behaviour in the wild is documented as
/// unobserved rather than claimed.

@main struct GuardTests {
    static func main() {
        var failures: [String] = []

        func check(_ name: String, _ condition: Bool) {
            print(condition ? "[OK] \(name)" : "[FAIL] \(name)")
            if !condition { failures.append(name) }
        }

        func fires(_ chunks: [String]) -> Bool {
        // The production defaults, so the tests judge what ships.
        var guardState = RepetitionGuard()
            var fired = false
            for chunk in chunks {
                if guardState.observe(chunk) {
                    fired = true
                    break
                }
            }
            return fired
        }

        // A normal answer never trips it, however it is chunked.
        let sentence = "The quick brown fox jumps over the lazy dog and keeps walking through the field."
        check("plain sentence does not fire", !fires([sentence]))
        check("plain sentence, one character at a time", !fires(sentence.map(String.init)))

        // A word loop fires regardless of how the text arrives.
        let bananaWords = Array(repeating: "banana", count: 40)
        check("repeated word, word at a time", fires(bananaWords))
        check("repeated word, all at once", fires([bananaWords.joined(separator: " ")]))
        check("repeated word, split mid-word", fires(bananaWords.joined(separator: " ").map(String.init)))

        // A phrase loop fires.
        let phrase = Array(repeating: "the sky is blue. ", count: 12)
        check("repeated phrase", fires([phrase.joined()]))
        check("repeated phrase, one character at a time", fires(phrase.joined().map(String.init)))

        // Legitimate emphasis is not a loop.
        check("doubled word is fine", !fires(["This is very very good."]))
        check("three repeats is fine", !fires([Array(repeating: "yes", count: 3).joined(separator: " ")]))
        check("listing the same word twice is fine", !fires(["blue blue green red yellow orange purple."]))

        // Ordinary prose with a repeated short word does not fire.
        let prose = "It was a long day and the work was hard but the result was good and the team was happy with it."
        check("ordinary prose does not fire", !fires(prose.split(separator: " ").map(String.init)))

        // The exact text the on-device model produced when asked to repeat itself: noisy repetition
        // with drifting spaces and glued words.
        let observedBananaLoop = String(repeating: "banana banana bananabanana ", count: 30)
        check("observed banana loop fires", fires(observedBananaLoop.map(String.init)))
        check("observed banana loop fires as one chunk", fires([observedBananaLoop]))
        let observedSentenceLoop = String(repeating: "the sky is blue. ", count: 40)
        check("observed sentence loop fires", fires([observedSentenceLoop]))

        // The exact staircase loop seen in the app: growing fragments glued together, which defeats
        // exact-block matching but drives the distinct-word ratio down.
        let staircase = String(repeating: "The messageThe message \"GOAL-The message \"GOAL-VERIFIED-The message \"GOAL-VERIFIED-7\" has been successfully printed to the terminal", count: 4)
        check("observed staircase loop fires", fires([staircase]))
        check("observed staircase loop fires word at a time", fires(staircase.split(separator: " ").map(String.init)))

        // The short staircase the model produced for a one-line command: three glued repeats of a
        // growing fragment. Too short for the vocabulary signal, so block detection must catch it.
        let shortStaircase = "GOGOAL-GOAL-VERGOAL-VERIFIEDGOAL-VERIFIED-GOAL-VERIFIED-7GOAL-VERIFIED-7GOAL-VERIFIED-7"
        check("short staircase loop fires", fires([shortStaircase]))

        // Observed in the app: a long phrase repeated with drifting spacing and case.
        let noisyPhrase = String(repeating: "The command executed successfully, producing the output: ", count: 4)
            .replacingOccurrences(of: "output: The", with: "output:The")
        check("noisy phrase loop fires", fires([noisyPhrase]))
        check("noisy phrase loop fires word at a time", fires(noisyPhrase.split(separator: " ").map(String.init)))

        // Observed in the app: a phrase loop with staircase fragments glued between repeats. The
        // fragments defeat word- and character-level ratios; only shingles see it.
        let staircasePhrase = String(repeating: "The command executed successfully, outputting CLE", count: 3)
            + "The command executed successfully, outputting CLEANThe command executed successfully, outputting `CLEAN-CHECK"
        check("staircase phrase loop fires", fires([staircasePhrase]))
        check("staircase phrase loop fires word at a time", fires(staircasePhrase.split(separator: " ").map(String.init)))

        // An enumerated list is low-variety but not a loop.
        let list = (1...30).map { "Item \($0)" }.joined(separator: " ")
        check("enumerated list does not fire", !fires([list]))

        // A long, varied answer must survive the vocabulary check.
        let varied = (1...60).map { "word\($0)" }.joined(separator: " ")
        check("varied answer does not fire", !fires([varied]))
        check("varied answer, word at a time", !fires(varied.split(separator: " ").map(String.init)))

        print(failures.isEmpty ? "all guard checks passed" : "\(failures.count) guard check(s) failed")
        exit(failures.isEmpty ? 0 : 1)

    }
}
