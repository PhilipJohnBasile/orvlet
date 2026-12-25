// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// orvlet-engine-client: the public stdio caller of OrvletEngineClient
// (specs/orvlet-engine-client-row-1193.md, "Stdio caller"). It reads one JSON request line from
// standard input, writes one JSON result line to standard output, and never outlives the program
// that started it: the parent's exit, SIGINT, SIGTERM and SIGHUP cancel the request.

import Darwin
import Dispatch
import Foundation
import OrvletEngineClient

@main
struct OrvletEngineClientTool {
  static func main() async {
    signal(SIGPIPE, SIG_IGN)
    if CommandLine.arguments.dropFirst().contains(where: { $0 == "--help" || $0 == "-h" }) {
      print("""
        usage: orvlet-engine-client < request.json
        Reads one JSON request line from standard input:
          {"endpoint":"http://127.0.0.1:<port>/v1","apiKey":"orvlet-key-…","model":"<loaded model id>",
           "messages":[{"role":"user","content":"…"}],"maxOutputTokens":256,"temperature":0,"deadlineSeconds":120}
        and writes one JSON result line. Exit status: 0 success, 1 request failure, 2 invalid input, 130 cancelled.
        """)
      exit(0)
    }
    guard CommandLine.arguments.count == 1 else {
      finish(.init(.invalidRequest, "orvlet-engine-client takes no arguments; write the request on standard input."))
    }

    // Watch the parent before reading, so a parent that dies while the request is written is noticed.
    let parent = getppid()
    let work = WorkSlot()
    var watchers: [any DispatchSourceProtocol] = []
    if parent > 1 {
      let source = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .global())
      source.setEventHandler { @Sendable in work.cancel() }
      source.resume()
      watchers.append(source)
    }
    for signalNumber in [SIGINT, SIGTERM, SIGHUP] {
      signal(signalNumber, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: signalNumber, queue: .global())
      source.setEventHandler { @Sendable in work.cancel() }
      source.resume()
      watchers.append(source)
    }
    // The parent may already be gone (reparented) before the watch began.
    if parent > 1, getppid() != parent { work.cancel() }

    let line: Data
    do {
      line = try readRequestLine()
    } catch let failure as OrvletEngineClient.Failure {
      finish(failure)
    } catch {
      finish(.init(.invalidRequest, "Standard input could not be read."))
    }
    let parsed: OrvletEngineStdioRequest
    do {
      parsed = try OrvletEngineStdioRequest.parse(line)
    } catch let failure as OrvletEngineClient.Failure {
      finish(failure)
    } catch {
      finish(.init(.invalidRequest, "The request could not be read."))
    }

    let client = OrvletEngineClient(configuration: parsed.configuration)
    let request = parsed.request
    let task = Task { try await client.complete(request) }
    work.install(task)
    let result = await task.result
    withExtendedLifetime(watchers) {}
    switch result {
    case .success(let completion):
      write(OrvletEngineStdioResult.success(completion))
      exit(0)
    case .failure(let failure as OrvletEngineClient.Failure):
      finish(failure)
    case .failure:
      finish(.init(.invalidResponse, "The Orvlet Engine request failed unexpectedly."))
    }
  }

  /// Reads up to the first newline (or the end of input), at most 2 MiB.
  static func readRequestLine() throws -> Data {
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 65_536)
    while true {
      let count = read(STDIN_FILENO, &buffer, buffer.count)
      if count < 0 {
        if errno == EINTR { continue }
        throw OrvletEngineClient.Failure(.invalidRequest, "Standard input could not be read.")
      }
      if count == 0 { break }
      if let newline = buffer[..<count].firstIndex(of: 0x0A) {
        data.append(contentsOf: buffer[..<newline])
        break
      }
      data.append(contentsOf: buffer[..<count])
      guard data.count <= OrvletEngineStdioRequest.maximumBytes else {
        throw OrvletEngineClient.Failure(.invalidRequest, "The request is larger than 2 MiB.")
      }
    }
    while let last = data.last, last == 0x0D || last == 0x20 || last == 0x09 { data.removeLast() }
    guard !data.isEmpty else {
      throw OrvletEngineClient.Failure(.invalidRequest, "Write one JSON request line on standard input.")
    }
    return data
  }

  static func write(_ data: Data) {
    data.withUnsafeBytes { raw in
      var offset = 0
      while offset < raw.count {
        let written = Darwin.write(STDOUT_FILENO, raw.baseAddress!.advanced(by: offset), raw.count - offset)
        if written < 0 && errno == EINTR { continue }
        guard written > 0 else { return }
        offset += written
      }
    }
  }

  static func finish(_ failure: OrvletEngineClient.Failure) -> Never {
    write(OrvletEngineStdioResult.failure(failure))
    switch failure.code {
    case .cancelled: exit(130)
    case .invalidRequest, .invalidConfiguration: exit(2)
    default: exit(1)
    }
  }
}

/// Holds the request task. A watcher that fires before the request started ends the tool at once
/// (nothing was sent yet); afterwards it cancels the request, which closes the gateway connection.
final class WorkSlot: @unchecked Sendable {
  private let lock = NSLock()
  private var task: Task<OrvletEngineClient.Completion, any Error>?
  private var cancelled = false

  func install(_ task: Task<OrvletEngineClient.Completion, any Error>) {
    let cancelNow = lock.withLock { () -> Bool in
      self.task = task
      return cancelled
    }
    if cancelNow { task.cancel() }
  }

  func cancel() {
    let task = lock.withLock { () -> Task<OrvletEngineClient.Completion, any Error>? in
      cancelled = true
      return self.task
    }
    guard let task else {
      OrvletEngineClientTool.finish(.init(.cancelled, "The request was cancelled before it was sent."))
    }
    task.cancel()
  }
}
