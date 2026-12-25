import Foundation
import Testing
@testable import OrvletIsolatedVMWorkspace

struct GuestExecutionProtocolTests {
  @Test func decodesFramesAcrossPartialReadsAndKeepsFollowingMessages() throws {
    let requestId = UUID().uuidString
    let nonce = "0123456789abcdef0123456789abcdef"
    let ready = try IsolatedVMGuestMessage(kind: .ready, requestId: requestId, nonce: nonce)
    let stdout = try IsolatedVMGuestMessage(
      kind: .stdout,
      requestId: requestId,
      nonce: nonce,
      sequence: 1,
      payload: Data("workspace output".utf8)
    )
    let input = try IsolatedVMFrameCodec.encode(ready) + IsolatedVMFrameCodec.encode(stdout)
    var decoder = IsolatedVMFrameDecoder()

    #expect(try decoder.append(input.prefix(3)).isEmpty)
    #expect(decoder.hasIncompleteFrame)
    let decoded = try decoder.append(input.dropFirst(3))

    #expect(decoded == [ready, stdout])
    #expect(!decoder.hasIncompleteFrame)
  }

  @Test func rejectsWrongNonceAndInvalidKindsBeforeEncoding() throws {
    #expect(throws: IsolatedVMProtocolError.self) {
      try IsolatedVMGuestMessage(kind: .ready, requestId: UUID().uuidString, nonce: "short")
    }
    #expect(throws: IsolatedVMProtocolError.self) {
      try IsolatedVMGuestMessage(kind: .stdout, requestId: UUID().uuidString, nonce: "0123456789abcdef0123456789abcdef")
    }
  }

  @Test func rejectsInvalidWorkingDirectoryAndResize() throws {
    #expect(throws: IsolatedVMProtocolError.self) {
      try IsolatedVMGuestMessage(
        kind: .start,
        requestId: UUID().uuidString,
        nonce: "0123456789abcdef0123456789abcdef",
        command: IsolatedVMGuestCommand(file: "/bin/sh", arguments: [], workingDirectory: "relative", environment: [:])
      )
    }
    #expect(throws: IsolatedVMProtocolError.self) {
      try IsolatedVMGuestMessage(
        kind: .resize,
        requestId: UUID().uuidString,
        nonce: "0123456789abcdef0123456789abcdef",
        columns: 0,
        rows: 24
      )
    }
  }

  @Test func validatesGuestOnlyWorkspacePathsAndStartRouting() throws {
    let requestId = UUID().uuidString
    let nonce = "0123456789abcdef0123456789abcdef"
    let command = IsolatedVMGuestCommand(
      file: "/bin/sh",
      arguments: ["-c", "pwd"],
      workingDirectory: "/workspace/project",
      environment: [:]
    )
    let share = IsolatedVMWorkspaceShare(tag: "workspace-project", path: "/workspace/project", readOnly: true)
    let start = try IsolatedVMGuestMessage(
      kind: .start,
      requestId: requestId,
      nonce: nonce,
      command: command,
      workspaceShares: [share],
      network: .off
    )
    #expect(start.workspaceShares == [share])

    #expect(throws: IsolatedVMProtocolError.self) {
      try IsolatedVMGuestMessage(
        kind: .start,
        requestId: requestId,
        nonce: nonce,
        command: IsolatedVMGuestCommand(
          file: "/bin/sh",
          arguments: [],
          workingDirectory: "/tmp/project",
          environment: [:]
        ),
        workspaceShares: [share],
        network: .off
      )
    }
  }

  @Test func refusesOversizedFrameHeader() throws {
    var decoder = IsolatedVMFrameDecoder()
    let header = Data([0, 0x10, 0, 1])
    #expect(throws: IsolatedVMProtocolError.frameTooLarge(1_048_577)) {
      try decoder.append(header)
    }
  }

  @Test func rejectsUnknownProtocolFields() throws {
    let json = Data(
      "{\"version\":1,\"kind\":\"ready\",\"requestId\":\"00000000-0000-4000-8000-000000000001\",\"nonce\":\"0123456789abcdef0123456789abcdef\",\"sequence\":0,\"unexpected\":true}".utf8
    )
    let length = UInt32(json.count)
    var frame = Data([
      UInt8((length >> 24) & 0xff),
      UInt8((length >> 16) & 0xff),
      UInt8((length >> 8) & 0xff),
      UInt8(length & 0xff),
    ])
    frame.append(json)
    var decoder = IsolatedVMFrameDecoder()
    #expect(throws: IsolatedVMProtocolError.malformedJSON) { try decoder.append(frame) }
  }

  @Test func rejectsStaleLaunchAndReplayedReplies() throws {
    let requestId = UUID().uuidString
    let nonce = "0123456789abcdef0123456789abcdef"
    var validator = IsolatedVMGuestReplyValidator(requestId: requestId, nonce: nonce)
    let ready = try IsolatedVMGuestMessage(kind: .ready, requestId: requestId, nonce: nonce)
    let output = try IsolatedVMGuestMessage(
      kind: .stdout,
      requestId: requestId,
      nonce: nonce,
      sequence: 1,
      payload: Data("ok".utf8)
    )
    try validator.accept(ready)
    try validator.accept(output)

    #expect(throws: IsolatedVMProtocolError.self) { try validator.accept(output) }
    let priorLaunch = try IsolatedVMGuestMessage(
      kind: .exit,
      requestId: UUID().uuidString,
      nonce: nonce,
      sequence: 2,
      exitCode: 0
    )
    #expect(throws: IsolatedVMProtocolError.self) { try validator.accept(priorLaunch) }
  }

  @Test func protocolErrorDescriptionsAreBoundedEnglishMessages() {
    let errors: [IsolatedVMProtocolError] = [
      .frameTooLarge(2_000_000),
      .invalidFrameLength(0),
      .malformedJSON,
      .unsupportedVersion(99),
      .invalidMessage("reply belongs to another VM launch"),
    ]
    for error in errors {
      #expect(!error.description.isEmpty)
      #expect(!error.description.contains("NSCocoaErrorDomain"))
      #expect(error.description.hasPrefix("The isolated VM guest "))
    }
  }
}
