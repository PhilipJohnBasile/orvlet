import Foundation

/// The local quality suite for the tuner (specs/engine-model-tuning.md, "Quality suite"): 40 fixed prompts checked
/// without a network or a second model. Exact math, instruction rules, JSON that must match a schema, small code
/// tasks checked by running their unit tests in a temporary directory, and a long-context needle at 16K and 64K tokens.
/// A candidate setting is scored by how many it passes; a speed win may not cost more than the user's tolerance.
enum EngineQualityCategory: String, Codable, Sendable, CaseIterable { case math, instruction, toolJSON, code, needle }

struct EngineQualityTask: Sendable {
  let id: String
  let category: EngineQualityCategory
  let system: String?
  let prompt: String
  let maxTokens: Int
  /// Prompt size in tokens, roughly, for the long-context tasks (0 otherwise).
  let contextTokens: Int
  let check: @Sendable (String) async -> Bool
}

/// The settings a quality candidate changes. nil keeps the model's own default.
struct EngineQualityConfig: Codable, Equatable, Sendable {
  enum Profile: String, Codable, Sendable { case full, compact }
  var temperature: Double?
  var topP: Double?
  var topK: Int?
  var minP: Double?
  var repetitionPenalty: Double?
  var presencePenalty: Double?
  /// nil lets the model decide; false turns reasoning off where the model allows it.
  var thinking: Bool?
  var thinkingBudget: Int?
  var profile: Profile = .full

  var isDefault: Bool { self == EngineQualityConfig() }

  /// A short name for the changes, for the tuning table.
  var label: String {
    var parts: [String] = []
    if let temperature { parts.append("temperature \(temperature)") }
    if let topP { parts.append("top_p \(topP)") }
    if let topK { parts.append("top_k \(topK)") }
    if let minP { parts.append("min_p \(minP)") }
    if let repetitionPenalty { parts.append("repetition \(repetitionPenalty)") }
    if let presencePenalty { parts.append("presence \(presencePenalty)") }
    if let thinking { parts.append(thinking ? "reasoning on" : "reasoning off") }
    if let thinkingBudget { parts.append("reasoning budget \(thinkingBudget)") }
    if profile == .compact { parts.append("compact prompt") }
    return parts.isEmpty ? "model defaults" : parts.joined(separator: ", ")
  }

  func apply(to request: inout LocalInferenceRequest) {
    if let temperature { request.temperature = temperature }
    if let topP { request.sampling.topP = topP }
    if let topK { request.sampling.topK = topK }
    if let minP { request.sampling.minP = minP }
    if let repetitionPenalty { request.sampling.repetitionPenalty = repetitionPenalty }
    if let presencePenalty { request.sampling.presencePenalty = presencePenalty }
    if let thinking { request.thinking = thinking }
    if let thinkingBudget { request.thinkingBudget = thinkingBudget }
  }
}

struct EngineQualityScore: Codable, Equatable, Sendable {
  struct Item: Codable, Equatable, Sendable { let id: String; let category: EngineQualityCategory; let passed: Bool; var note: String? = nil }
  var items: [Item]
  /// Wall-clock seconds and generated tokens the run took: the cost a faster setting saves.
  var seconds: Double = 0
  var outputTokens: Int = 0
  /// Every request failed (the model or engine refused the setting, for example Flint's always-on reasoning): not a quality result.
  var rejected: Bool { !items.isEmpty && items.allSatisfy { $0.note?.hasPrefix("request failed") == true } }
  var passed: Int { items.filter(\.passed).count }
  var total: Int { items.count }
  /// 0...1.
  var rate: Double { items.isEmpty ? 0 : Double(passed) / Double(total) }
  func rate(_ category: EngineQualityCategory) -> Double {
    let own = items.filter { $0.category == category }
    return own.isEmpty ? 0 : Double(own.filter(\.passed).count) / Double(own.count)
  }
}

/// Resumes a continuation exactly once, from whichever of exit or timeout comes first.
private final class OnceBox: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Bool, Never>?
  init(_ continuation: CheckedContinuation<Bool, Never>) { self.continuation = continuation }
  func finish(_ value: Bool) {
    lock.lock(); let c = continuation; continuation = nil; lock.unlock()
    c?.resume(returning: value)
  }
}

enum EngineQualitySuite {
  // MARK: Tasks

  static let fullSystem = """
    You are a careful assistant running on a user's own Mac. Follow the user's instructions exactly. When asked for a \
    format, produce only that format. When asked for a number, end with the number. Do not add commentary the user \
    did not ask for. If a request has several parts, answer every part in order.
    """
  static let compactSystem = "Follow the instructions exactly."

  static func tasks(maxContextTokens: Int? = nil) -> [EngineQualityTask] {
    var out: [EngineQualityTask] = []
    out += mathTasks() + instructionTasks() + toolTasks() + codeTasks() + needleTasks(maxContextTokens: maxContextTokens)
    return out
  }

  /// The integer the answer ends with (commas removed), or nil.
  static func finalInteger(_ text: String) -> Int? {
    let cleaned = text.replacingOccurrences(of: ",", with: "")
    var number = ""
    var last: String?
    for character in cleaned {
      if character.isNumber || (character == "-" && number.isEmpty) { number.append(character) } else {
        if number.count > 0, number != "-" { last = number }
        number = ""
      }
    }
    if number.count > 0, number != "-" { last = number }
    return last.flatMap(Int.init)
  }

  private static func mathTasks() -> [EngineQualityTask] {
    let cases: [(String, Int)] = [
      ("What is 17 × 23?", 391), ("What is 144 divided by 12, plus 9?", 21), ("What is 1000 minus 387?", 613),
      ("What is 25% of 480?", 120), ("What is the sum of the integers from 1 to 20?", 210), ("What is 2 to the power of 10?", 1024),
      ("A train travels 60 km per hour for 2.5 hours. How many km does it travel?", 150),
      ("What is 13 × 13 − 69?", 100), ("What is the remainder when 100 is divided by 7?", 2),
      ("How many seconds are in 3 hours?", 10800), ("What is 999 + 111?", 1110), ("What is 7 factorial divided by 6 factorial?", 7),
    ]
    return cases.enumerated().map { index, entry in
      EngineQualityTask(id: "math-\(index + 1)", category: .math, system: nil,
        prompt: entry.0 + " Think briefly and end your answer with just the final number.", maxTokens: 700, contextTokens: 0,
        check: { finalInteger($0) == entry.1 })
    }
  }

  private static func lines(_ text: String) -> [String] {
    text.split(separator: "\n", omittingEmptySubsequences: true).map { $0.trimmingCharacters(in: .whitespaces) }
  }

  private static func instructionTasks() -> [EngineQualityTask] {
    func task(_ n: Int, _ prompt: String, _ check: @escaping @Sendable (String) -> Bool) -> EngineQualityTask {
      EngineQualityTask(id: "instruction-\(n)", category: .instruction, system: nil, prompt: prompt, maxTokens: 700, contextTokens: 0,
        check: { check($0.trimmingCharacters(in: .whitespacesAndNewlines)) })
    }
    return [
      task(1, "Describe the ocean in one sentence. Use only lowercase letters.") { $0.contains(where: \.isLetter) && $0 == $0.lowercased() },
      task(2, "List exactly three fruits as bullet points, each line starting with '- ' and nothing else.") {
        let l = lines($0); return l.count == 3 && l.allSatisfy { $0.hasPrefix("- ") }
      },
      task(3, "Write one sentence about cats that contains the word 'velvet'.") { $0.lowercased().contains("velvet") },
      task(4, "Reply with exactly the single word: ready") { $0.lowercased().trimmingCharacters(in: .punctuationCharacters) == "ready" },
      task(5, "Write a sentence about rain. End the reply with the exact text END.") { $0.hasSuffix("END") },
      task(6, "Explain gravity in at most 15 words.") { $0.split(whereSeparator: \.isWhitespace).count <= 15 && !$0.isEmpty },
      task(7, "Start your reply with the exact text 'Answer:' and then name the largest planet.") { $0.hasPrefix("Answer:") && $0.lowercased().contains("jupiter") },
      task(8, "Give exactly two sentences about the moon. Do not use the letter 'z'.") {
        !$0.lowercased().contains("z") && $0.split(whereSeparator: { ".!?".contains($0) }).count == 2
      },
      task(9, "Write the numbers one to five separated by commas on a single line, with no other text.") {
        $0.replacingOccurrences(of: " ", with: "") == "1,2,3,4,5" || $0.lowercased().replacingOccurrences(of: " ", with: "") == "one,two,three,four,five"
      },
      task(10, "Translate 'good morning' into French and Spanish, one per line, formatted exactly 'French: ...' and 'Spanish: ...'.") {
        let l = lines($0); return l.count == 2 && l[0].hasPrefix("French:") && l[1].hasPrefix("Spanish:")
      },
    ]
  }

  /// A small JSON-schema check: object type, required keys, property types and enums.
  static func matches(schema: [String: Any], value: Any) -> Bool {
    switch schema["type"] as? String {
    case "object":
      guard let object = value as? [String: Any] else { return false }
      for key in (schema["required"] as? [String]) ?? [] where object[key] == nil { return false }
      let properties = (schema["properties"] as? [String: Any]) ?? [:]
      for (key, sub) in properties {
        if let child = object[key], let childSchema = sub as? [String: Any], !matches(schema: childSchema, value: child) { return false }
      }
      if (schema["additionalProperties"] as? Bool) == false, object.keys.contains(where: { properties[$0] == nil }) { return false }
      return true
    case "string":
      guard let text = value as? String else { return false }
      if let options = schema["enum"] as? [String] { return options.contains(text) }
      return true
    case "integer": return (value as? NSNumber).map { CFGetTypeID($0) != CFBooleanGetTypeID() && floor($0.doubleValue) == $0.doubleValue } ?? false
    case "number": return (value as? NSNumber).map { CFGetTypeID($0) != CFBooleanGetTypeID() } ?? false
    case "boolean": return (value as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() } ?? false
    case "array":
      guard let array = value as? [Any] else { return false }
      if let item = schema["items"] as? [String: Any] { return array.allSatisfy { matches(schema: item, value: $0) } }
      return true
    default: return true
    }
  }

  /// The first JSON object in a reply (a fenced block is accepted).
  static func firstJSONObject(_ text: String) -> Any? {
    guard let start = text.firstIndex(of: "{") else { return nil }
    var depth = 0, inString = false, escaped = false
    var index = start
    while index < text.endIndex {
      let c = text[index]
      if inString { if escaped { escaped = false } else if c == "\\" { escaped = true } else if c == "\"" { inString = false } } else if c == "\"" { inString = true } else if c == "{" { depth += 1 } else if c == "}" {
        depth -= 1
        if depth == 0 { return try? JSONSerialization.jsonObject(with: Data(text[start...index].utf8)) }
      }
      index = text.index(after: index)
    }
    return nil
  }

  private static func toolTasks() -> [EngineQualityTask] {
    func task(_ n: Int, _ ask: String, schema: String, expect: @escaping @Sendable ([String: Any]) -> Bool) -> EngineQualityTask {
      let parsed = (try? JSONSerialization.jsonObject(with: Data(schema.utf8))) as? [String: Any] ?? [:]
      nonisolated(unsafe) let boxed = parsed
      return EngineQualityTask(id: "tool-\(n)", category: .toolJSON, system: nil,
        prompt: "\(ask)\nReply with only one JSON object that matches this JSON schema, with no other text:\n\(schema)", maxTokens: 700, contextTokens: 0,
        check: { text in
          guard let value = firstJSONObject(text), matches(schema: boxed, value: value), let object = value as? [String: Any] else { return false }
          return expect(object)
        })
    }
    return [
      task(1, "Call the weather tool for Paris in celsius.", schema: #"{"type":"object","required":["city","unit"],"properties":{"city":{"type":"string"},"unit":{"type":"string","enum":["celsius","fahrenheit"]}}}"#) {
        ($0["city"] as? String)?.lowercased() == "paris" && $0["unit"] as? String == "celsius"
      },
      task(2, "Create a calendar event titled 'Dentist' lasting 45 minutes.", schema: #"{"type":"object","required":["title","minutes"],"properties":{"title":{"type":"string"},"minutes":{"type":"integer"}}}"#) {
        ($0["title"] as? String)?.lowercased() == "dentist" && ($0["minutes"] as? Int) == 45
      },
      task(3, "Search for 'swift concurrency' and return at most 3 results.", schema: #"{"type":"object","required":["query","limit"],"properties":{"query":{"type":"string"},"limit":{"type":"integer"}}}"#) {
        ($0["query"] as? String)?.lowercased().contains("swift concurrency") == true && ($0["limit"] as? Int) == 3
      },
      task(4, "Set the thermostat to 21.5 degrees and turn it on.", schema: #"{"type":"object","required":["temperature","on"],"properties":{"temperature":{"type":"number"},"on":{"type":"boolean"}}}"#) {
        ($0["temperature"] as? Double) == 21.5 && ($0["on"] as? Bool) == true
      },
      task(5, "Tag the file 'notes.txt' with the tags red and blue.", schema: #"{"type":"object","required":["file","tags"],"properties":{"file":{"type":"string"},"tags":{"type":"array","items":{"type":"string"}}}}"#) {
        ($0["file"] as? String) == "notes.txt" && Set(($0["tags"] as? [String]) ?? []) == ["red", "blue"]
      },
      task(6, "Set the log level to debug for the module 'net'.", schema: #"{"type":"object","required":["module","level"],"properties":{"module":{"type":"string"},"level":{"type":"string","enum":["error","warn","info","debug"]}}}"#) {
        ($0["module"] as? String) == "net" && ($0["level"] as? String) == "debug"
      },
    ]
  }

  /// Runs `python3` on a script in a temporary directory; true when it exits 0 within `seconds`.
  static func runPython(_ source: String, seconds: Double = 10) async -> Bool {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-quality-\(UUID().uuidString)")
    do { try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true) } catch { return false }
    defer { try? FileManager.default.removeItem(at: directory) }
    let script = directory.appendingPathComponent("check.py")
    guard (try? source.write(to: script, atomically: true, encoding: .utf8)) != nil else { return false }
    return await withCheckedContinuation { continuation in
      let process = Process()
      process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
      process.arguments = ["python3", script.path]
      process.currentDirectoryURL = directory
      process.standardOutput = FileHandle.nullDevice
      process.standardError = FileHandle.nullDevice
      process.environment = ["PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin"]
      let once = OnceBox(continuation)
      process.terminationHandler = { once.finish($0.terminationStatus == 0) }
      do { try process.run() } catch { return once.finish(false) }
      DispatchQueue.global().asyncAfter(deadline: .now() + seconds) { if process.isRunning { process.terminate() }; once.finish(false) }
    }
  }

  /// The code of the first fenced block, or the whole reply.
  static func code(from text: String) -> String {
    guard let open = text.range(of: "```") else { return text }
    var rest = text[open.upperBound...]
    if let newline = rest.firstIndex(of: "\n") { rest = rest[rest.index(after: newline)...] }
    if let close = rest.range(of: "```") { return String(rest[..<close.lowerBound]) }
    return String(rest)
  }

  private static func codeTasks() -> [EngineQualityTask] {
    let cases: [(String, String)] = [
      ("a function `is_palindrome(s)` returning True when the string reads the same backward, ignoring case", "assert is_palindrome('Level') and not is_palindrome('abc') and is_palindrome('')"),
      ("a function `fizz(n)` returning 'Fizz' for multiples of 3, 'Buzz' for multiples of 5, 'FizzBuzz' for both, else the number as a string", "assert fizz(3)=='Fizz' and fizz(10)=='Buzz' and fizz(15)=='FizzBuzz' and fizz(7)=='7'"),
      ("a function `flatten(xs)` that flattens a list of lists one level", "assert flatten([[1],[2,3],[]])==[1,2,3] and flatten([])==[]"),
      ("a function `count_vowels(s)` returning the number of vowels a, e, i, o, u in any case", "assert count_vowels('Hello World')==3 and count_vowels('xyz')==0"),
      ("a function `fib(n)` returning the n-th Fibonacci number with fib(0)=0 and fib(1)=1", "assert [fib(i) for i in range(8)]==[0,1,1,2,3,5,8,13]"),
      ("a function `dedupe(xs)` that removes duplicates from a list and keeps the first occurrences in order", "assert dedupe([3,1,3,2,1])==[3,1,2] and dedupe([])==[]"),
      ("a function `reverse_words(s)` that reverses the order of the space-separated words in a string", "assert reverse_words('a b c')=='c b a' and reverse_words('hello')=='hello'"),
      ("a function `gcd(a, b)` returning the greatest common divisor of two positive integers", "assert gcd(12, 18)==6 and gcd(7, 13)==1 and gcd(10, 5)==5"),
    ]
    return cases.enumerated().map { index, entry in
      EngineQualityTask(id: "code-\(index + 1)", category: .code, system: nil,
        prompt: "Write Python 3 code defining \(entry.0). Reply with only one code block.", maxTokens: 900, contextTokens: 0,
        check: { await runPython(code(from: $0) + "\n" + entry.1 + "\n") })
    }
  }

  /// A deterministic filler paragraph of about `tokens` tokens (4 characters per token), with the needle inserted at `position`.
  static func haystack(tokens: Int, needle: String, position: Double) -> String {
    var sentences: [String] = []
    var characters = 0
    var n = 0
    while characters < tokens * 4 {
      n += 1
      let sentence = "Log entry \(n): the routine check of station \(n % 97) finished with no issues and the readings stayed normal."
      sentences.append(sentence)
      characters += sentence.count + 1
    }
    sentences.insert(needle, at: min(sentences.count, max(0, Int(Double(sentences.count) * position))))
    return sentences.joined(separator: " ")
  }

  private static func needleTasks(maxContextTokens: Int?) -> [EngineQualityTask] {
    var out: [EngineQualityTask] = []
    let sizes: [(Int, String)] = [(16_000, "16k"), (64_000, "64k")]
    let words = ["amber", "falcon", "quartz", "willow"]
    var n = 0
    for (tokens, name) in sizes {
      if let maxContextTokens, maxContextTokens < tokens + 2_000 { continue }
      for position in [0.25, 0.75] {
        let word = words[n % words.count]
        let code = "\(word)-\(4000 + n * 37)"
        n += 1
        let text = haystack(tokens: tokens, needle: "The vault access code is \(code).", position: position)
        out.append(EngineQualityTask(id: "needle-\(name)-\(Int(position * 100))", category: .needle, system: nil,
          prompt: "Read this log and answer the question after it.\n\n\(text)\n\nQuestion: What is the vault access code? Reply with just the code.",
          maxTokens: 600, contextTokens: tokens, check: { $0.lowercased().contains(code) }))
      }
    }
    return out
  }

  // MARK: Running

  /// Answer text with a leading reasoning span removed, so a check sees the answer.
  static func answer(from completion: LocalChatCompletion) -> String {
    var text = completion.text
    if let close = text.range(of: "</think>") { text = String(text[close.upperBound...]) }
    return text
  }

  static func run(model: String, responder: any LocalModelResponding, config: EngineQualityConfig = EngineQualityConfig(),
    tasks: [EngineQualityTask], maxTokensScale: Int = 1, progress: (@Sendable (Int, Int) -> Void)? = nil) async -> EngineQualityScore {
    // Row 2452: a quality benchmark also measures without a GPU power cap.
    EngineGPUPowerLimit.shared.beginBenchmark()
    defer { EngineGPUPowerLimit.shared.endBenchmark() }
    var items: [EngineQualityScore.Item] = []
    var tokens = 0
    let started = ContinuousClock.now
    for (index, task) in tasks.enumerated() {
      if Task.isCancelled { break }
      var messages: [LocalChatMessage] = []
      let system = task.system ?? (config.profile == .full ? fullSystem : compactSystem)
      messages.append(LocalChatMessage(role: .system, content: system))
      messages.append(LocalChatMessage(role: .user, content: task.prompt))
      var request = LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: true)
      // A model that writes a long reasoning span first (Flint) needs room for it before the answer.
      request.maxTokens = task.maxTokens * max(1, maxTokensScale)
      request.temperature = 0
      config.apply(to: &request)
      do {
        let completion = try await responder.complete(model: model, request: request)
        tokens += completion.outputTokens
        let passed = await task.check(answer(from: completion))
        items.append(.init(id: task.id, category: task.category, passed: passed))
      } catch {
        items.append(.init(id: task.id, category: task.category, passed: false, note: "request failed: \(error.localizedDescription)"))
      }
      progress?(index + 1, tasks.count)
    }
    let elapsed = ContinuousClock.now - started
    return EngineQualityScore(items: items, seconds: Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18, outputTokens: tokens)
  }
}
