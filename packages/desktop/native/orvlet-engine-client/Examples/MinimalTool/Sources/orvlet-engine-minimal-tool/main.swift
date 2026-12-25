// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// orvlet-engine-minimal-tool <endpoint> <model>
// Reads the gateway key from the first line of standard input and the prompt from the rest, sends
// one bounded request to the user's Orvlet Engine, and prints the validated answer and its usage.

import Foundation
import OrvletEngineClient

let arguments = CommandLine.arguments
guard arguments.count == 3, let endpoint = URL(string: arguments[1]) else {
  FileHandle.standardError.write(Data("usage: orvlet-engine-minimal-tool <endpoint> <model> < key-and-prompt\n".utf8))
  exit(2)
}
let key = readLine(strippingNewline: true) ?? ""
var promptLines: [String] = []
while let line = readLine(strippingNewline: true) { promptLines.append(line) }

do {
  let client = OrvletEngineClient(configuration: try .init(endpoint: endpoint, apiKey: key, model: arguments[2]))
  let answer = try await client.complete(.init(
    messages: [.init(role: .user, content: promptLines.joined(separator: "\n"))],
    temperature: 0,
    budget: .init(maxOutputTokens: 48, deadline: .seconds(60))))
  print(answer.text)
  print("usage: prompt=\(answer.usage.promptTokens) completion=\(answer.usage.completionTokens) finish=\(answer.finishReason.rawValue)")
} catch let failure as OrvletEngineClient.Failure {
  FileHandle.standardError.write(Data("\(failure.code.rawValue): \(failure.message)\n".utf8))
  exit(1)
}
