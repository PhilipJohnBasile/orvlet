import Foundation

/// Detects degenerate repetition in a stream of generated text.
///
/// The on-device model can fall into a loop and keep emitting the same words until the context window
/// is spent. This guard watches the tail of the generated text and reports when the model is stuck, so
/// a turn can end instead of filling the window with the same sentence.
///
/// Two signals are combined, both measured against the tail rather than the whole text:
///
/// - a short block (a word, or a phrase) repeated back to back at least `repeatLimit` times;
/// - the tail doubling, meaning the text is repeating a block at least as long as `minimumBlock`.
///
/// Both are checked on the text itself, so chunking does not matter: feeding the same text one
/// character at a time, one word at a time, or all at once produces the same verdict.
public struct RepetitionGuard {
    private var text = ""
    private let repeatLimit: Int
    private let minimumBlock: Int
    private let tailWindow: Int
    /// Identical trailing words need more repeats than identical blocks: "yes yes yes" is emphasis,
    /// while a repeated 12+ character fragment three times is a loop.
    private let phraseLimit: Int
    private let vocabularyWindow: Int
    /// A loop drives the distinct-word ratio in the tail toward zero. Real loops were measured at
    /// 1-11 distinct words per 40 ("The messageThe message ... GOALThe message ..."), while prose
    /// sits above 0.5 and an enumerated list ("Item 1 Item 2 ...") near 0.5. One third is the line.
    private let vocabularyRatio: Double

    public init(
        repeatLimit: Int = 3,
        minimumBlock: Int = 12,
        tailWindow: Int = 512,
        phraseLimit: Int = 4,
        vocabularyWindow: Int = 40,
        vocabularyRatio: Double = 1.0 / 3.0
    ) {
        self.repeatLimit = repeatLimit
        self.minimumBlock = minimumBlock
        self.tailWindow = tailWindow
        self.vocabularyWindow = vocabularyWindow
        self.phraseLimit = phraseLimit
        self.vocabularyRatio = vocabularyRatio
    }

    /// Adds generated text and reports whether the model is stuck.
    public mutating func observe(_ delta: String) -> Bool {
        text += delta
        if text.count > tailWindow { text = String(text.suffix(tailWindow)) }
        return isRepeatingBlock() || isRepeatingPhrase() || hasRepeatingShingles() || hasCollapsedVocabulary()
    }

    /// Loops drift in spacing and case ("output:The command" vs "output: The command"), so block and
    /// phrase matching compares normalized text: real repetition is noisy, and exact matching missed
    /// every observed loop on the first pass.
    private var normalized: String {
        text.lowercased().replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
    }

    /// Block matching compares letters and digits only: real loops glue words together
    /// ("output:The command" vs "output: The command"), and punctuation is not what repeats.
    private var dense: String {
        String(text.lowercased().filter { $0.isLetter || $0.isNumber })
    }

    /// The tail ends with the same block repeated `repeatLimit` times or more.
    private func isRepeatingBlock() -> Bool {
        let characters = Array(dense)
        guard characters.count >= minimumBlock * repeatLimit else { return false }
        for blockLength in minimumBlock...(characters.count / repeatLimit) {
            let block = Array(characters.suffix(blockLength))
            var repeats = 1
            var index = characters.count - blockLength
            while index - blockLength >= 0,
                  Array(characters[(index - blockLength)..<index]) == block {
                repeats += 1
                index -= blockLength
                if repeats >= repeatLimit { return true }
            }
        }
        return false
    }

    /// Repeated word quadruplets: the signal that survives interleaved staircase fragments
    /// ("... outputting CLEThe command executed successfully, outputting CLEANThe ..."), where the
    /// fragments inject unique words and defeat every word- and character-level ratio.
    private func hasRepeatingShingles() -> Bool {
        let words = normalized.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
        guard words.count >= 16 else { return false }
        let tail = Array(words.suffix(32))
        guard tail.count >= 8 else { return false }
        let shingle = 4
        guard tail.count > shingle else { return false }
        var seen = Set<String>()
        var total = 0
        for index in 0...(tail.count - shingle) {
            seen.insert(tail[index..<(index + shingle)].joined(separator: " "))
            total += 1
        }
        return Double(seen.count) <= Double(total) * 0.5
    }

    /// The last `vocabularyWindow` words use very few distinct words, which is what a loop looks like
    /// once the text stops being an exact repeat: the on-device model repeats itself with drifting
    /// spacing and glued words ("banana banana bananabanana"), so exact matching alone misses it.
    private func hasCollapsedVocabulary() -> Bool {
        let words = text.lowercased()
            .split(whereSeparator: { !$0.isLetter && !$0.isNumber })
            .map(String.init)
        guard words.count >= vocabularyWindow else { return false }
        let tail = words.suffix(vocabularyWindow)
        return Double(Set(tail).count) <= Double(tail.count) * vocabularyRatio
    }

    /// The tail ends with the same word repeated `repeatLimit` times or more.
    private func isRepeatingPhrase() -> Bool {
        let words = normalized.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).map(String.init)
        guard words.count >= phraseLimit else { return false }
        let tail = words.suffix(phraseLimit)
        guard let last = tail.last, !last.isEmpty else { return false }
        return tail.allSatisfy { $0 == last }
    }
}
