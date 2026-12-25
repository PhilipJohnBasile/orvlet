import Foundation

public enum IsolatedVMProtocolError: Error, Equatable, CustomStringConvertible {
  case frameTooLarge(Int)
  case invalidFrameLength(Int)
  case malformedJSON
  case unsupportedVersion(Int)
  case invalidMessage(String)

  public var description: String {
    switch self {
    case .frameTooLarge:
      return "The isolated VM guest frame exceeded the size limit."
    case .invalidFrameLength:
      return "The isolated VM guest sent an invalid frame length."
    case .malformedJSON:
      return "The isolated VM guest sent a malformed protocol message."
    case .unsupportedVersion:
      return "The isolated VM guest uses an unsupported protocol version."
    case let .invalidMessage(reason):
      return "The isolated VM guest protocol failed: \(reason)"
    }
  }
}

public enum IsolatedVMNetwork: String, Codable, Sendable {
  case off
  case on
  case allowlist
}

private struct GuestJSONKey: CodingKey {
  let stringValue: String
  let intValue: Int?

  init?(stringValue: String) {
    self.stringValue = stringValue
    self.intValue = nil
  }

  init?(intValue: Int) {
    self.stringValue = String(intValue)
    self.intValue = intValue
  }
}

private func strictGuestContainer(
  from decoder: Decoder,
  allowedKeys: Set<String>
) throws -> KeyedDecodingContainer<GuestJSONKey> {
  let container = try decoder.container(keyedBy: GuestJSONKey.self)
  let unknownKeys = Set(container.allKeys.map(\.stringValue)).subtracting(allowedKeys)
  guard unknownKeys.isEmpty else {
    throw DecodingError.dataCorrupted(.init(
      codingPath: decoder.codingPath,
      debugDescription: "VM protocol message contains an unknown field"
    ))
  }
  return container
}

private func guestJSONKey(_ value: String) -> GuestJSONKey {
  GuestJSONKey(stringValue: value)!
}

public struct IsolatedVMGuestCommand: Codable, Equatable, Sendable {
  public let file: String
  public let arguments: [String]
  public let workingDirectory: String
  public let environment: [String: String]

  public init(file: String, arguments: [String], workingDirectory: String, environment: [String: String]) {
    self.file = file
    self.arguments = arguments
    self.workingDirectory = workingDirectory
    self.environment = environment
  }

  public init(from decoder: Decoder) throws {
    let container = try strictGuestContainer(
      from: decoder,
      allowedKeys: ["file", "arguments", "workingDirectory", "environment"]
    )
    file = try container.decode(String.self, forKey: guestJSONKey("file"))
    arguments = try container.decode([String].self, forKey: guestJSONKey("arguments"))
    workingDirectory = try container.decode(String.self, forKey: guestJSONKey("workingDirectory"))
    environment = try container.decode([String: String].self, forKey: guestJSONKey("environment"))
  }
}

public struct IsolatedVMWorkspaceShare: Codable, Equatable, Sendable {
  public let tag: String
  public let path: String
  public let readOnly: Bool

  public init(tag: String, path: String, readOnly: Bool) {
    self.tag = tag
    self.path = path
    self.readOnly = readOnly
  }

  public init(from decoder: Decoder) throws {
    let container = try strictGuestContainer(from: decoder, allowedKeys: ["tag", "path", "readOnly"])
    tag = try container.decode(String.self, forKey: guestJSONKey("tag"))
    path = try container.decode(String.self, forKey: guestJSONKey("path"))
    readOnly = try container.decode(Bool.self, forKey: guestJSONKey("readOnly"))
  }
}

/// One versioned host/guest message. `payload` is Base64 JSON data; individual message kinds
/// validate which known fields they may use.
public struct IsolatedVMGuestMessage: Codable, Equatable, Sendable {
  public static let currentProtocolVersion = 1
  public static let maximumFrameBytes = 1_048_576
  public static let maximumPayloadBytes = 512 * 1024

  public enum Kind: String, Codable, Sendable {
    case start
    case ready
    case stdin
    case stdinEnd = "stdin-end"
    case resize
    case signal
    case stdout
    case stderr
    case exit
    case error
  }

  public let version: Int
  public let kind: Kind
  public let requestId: String
  public let nonce: String
  public let sequence: UInt64
  public let command: IsolatedVMGuestCommand?
  public let workspaceShares: [IsolatedVMWorkspaceShare]?
  public let network: IsolatedVMNetwork?
  public let payload: Data?
  public let exitCode: Int32?
  public let columns: UInt16?
  public let rows: UInt16?
  public let signal: String?
  public let code: String?
  public let message: String?

  public init(
    kind: Kind,
    requestId: String,
    nonce: String,
    sequence: UInt64 = 0,
    command: IsolatedVMGuestCommand? = nil,
    workspaceShares: [IsolatedVMWorkspaceShare]? = nil,
    network: IsolatedVMNetwork? = nil,
    payload: Data? = nil,
    exitCode: Int32? = nil,
    columns: UInt16? = nil,
    rows: UInt16? = nil,
    signal: String? = nil,
    code: String? = nil,
    message: String? = nil
  ) throws {
    self.version = Self.currentProtocolVersion
    self.kind = kind
    self.requestId = requestId
    self.nonce = nonce
    self.sequence = sequence
    self.command = command
    self.workspaceShares = workspaceShares
    self.network = network
    self.payload = payload
    self.exitCode = exitCode
    self.columns = columns
    self.rows = rows
    self.signal = signal
    self.code = code
    self.message = message
    try validate()
  }

  public init(from decoder: Decoder) throws {
    let container = try strictGuestContainer(
      from: decoder,
      allowedKeys: [
        "version", "kind", "requestId", "nonce", "sequence", "command", "workspaceShares",
        "network", "payload", "exitCode", "columns", "rows", "signal", "code", "message",
      ]
    )
    version = try container.decode(Int.self, forKey: guestJSONKey("version"))
    kind = try container.decode(Kind.self, forKey: guestJSONKey("kind"))
    requestId = try container.decode(String.self, forKey: guestJSONKey("requestId"))
    nonce = try container.decode(String.self, forKey: guestJSONKey("nonce"))
    sequence = try container.decode(UInt64.self, forKey: guestJSONKey("sequence"))
    command = try container.decodeIfPresent(IsolatedVMGuestCommand.self, forKey: guestJSONKey("command"))
    workspaceShares = try container.decodeIfPresent([IsolatedVMWorkspaceShare].self, forKey: guestJSONKey("workspaceShares"))
    network = try container.decodeIfPresent(IsolatedVMNetwork.self, forKey: guestJSONKey("network"))
    payload = try container.decodeIfPresent(Data.self, forKey: guestJSONKey("payload"))
    exitCode = try container.decodeIfPresent(Int32.self, forKey: guestJSONKey("exitCode"))
    columns = try container.decodeIfPresent(UInt16.self, forKey: guestJSONKey("columns"))
    rows = try container.decodeIfPresent(UInt16.self, forKey: guestJSONKey("rows"))
    signal = try container.decodeIfPresent(String.self, forKey: guestJSONKey("signal"))
    code = try container.decodeIfPresent(String.self, forKey: guestJSONKey("code"))
    message = try container.decodeIfPresent(String.self, forKey: guestJSONKey("message"))
  }

  public func validate() throws {
    guard version == Self.currentProtocolVersion else {
      throw IsolatedVMProtocolError.unsupportedVersion(version)
    }
    guard UUID(uuidString: requestId) != nil else {
      throw IsolatedVMProtocolError.invalidMessage("requestId must be a UUID")
    }
    guard nonce.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil else {
      throw IsolatedVMProtocolError.invalidMessage("nonce must be 32 lowercase hexadecimal characters")
    }
    if let payload, payload.count > Self.maximumPayloadBytes {
      throw IsolatedVMProtocolError.frameTooLarge(payload.count)
    }
    if let workspaceShares {
      guard !workspaceShares.isEmpty, workspaceShares.count <= 64,
            workspaceShares.allSatisfy({ share in
              share.tag.range(of: "^[a-zA-Z0-9._-]{1,64}$", options: .regularExpression) != nil &&
                share.path.hasPrefix("/workspace/") &&
                URL(fileURLWithPath: share.path).standardizedFileURL.path == share.path &&
                share.path.utf8.count <= 4096
            }), Set(workspaceShares.map(\.tag)).count == workspaceShares.count,
            Set(workspaceShares.map(\.path)).count == workspaceShares.count else {
        throw IsolatedVMProtocolError.invalidMessage("workspace shares are invalid")
      }
    }
    if let command {
      guard !command.file.isEmpty, command.file.hasPrefix("/"), command.file.utf8.count <= 4096 else {
        throw IsolatedVMProtocolError.invalidMessage("command file is empty or too long")
      }
      guard command.arguments.count <= 4096,
            command.arguments.allSatisfy({ !$0.contains("\0") && $0.utf8.count <= Self.maximumPayloadBytes }) else {
        throw IsolatedVMProtocolError.invalidMessage("command arguments exceed the protocol limits")
      }
      guard command.workingDirectory.hasPrefix("/"),
            URL(fileURLWithPath: command.workingDirectory).standardizedFileURL.path == command.workingDirectory,
            command.workingDirectory.utf8.count <= 4096 else {
        throw IsolatedVMProtocolError.invalidMessage("workingDirectory must be an absolute path")
      }
      guard command.environment.count <= 256,
            command.environment.allSatisfy({ key, value in
              !key.isEmpty && !key.contains("=") && !key.contains("\0") && !value.contains("\0") &&
                key.utf8.count <= 256 && value.utf8.count <= Self.maximumPayloadBytes
            }) else {
        throw IsolatedVMProtocolError.invalidMessage("environment exceeds the protocol limits")
      }
    }
    switch kind {
    case .start:
      guard let command, let workspaceShares, network != nil,
            workspaceShares.contains(where: { share in
              command.workingDirectory == share.path || command.workingDirectory.hasPrefix(share.path.hasSuffix("/") ? share.path : "\(share.path)/")
            }), payload == nil, exitCode == nil,
            signal == nil, code == nil, message == nil,
            (columns == nil) == (rows == nil), columns.map({ $0 > 0 }) ?? true,
            rows.map({ $0 > 0 }) ?? true else {
        throw IsolatedVMProtocolError.invalidMessage("start requires matching workspace shares and a valid command")
      }
    case .ready, .stdinEnd:
      guard command == nil, workspaceShares == nil, network == nil,
            payload == nil, exitCode == nil, columns == nil, rows == nil,
            signal == nil, code == nil, message == nil else {
        throw IsolatedVMProtocolError.invalidMessage("message has fields that are not valid for its kind")
      }
    case .stdin, .stdout, .stderr:
      guard command == nil, workspaceShares == nil, network == nil,
            payload != nil, exitCode == nil, columns == nil, rows == nil,
            signal == nil, code == nil, message == nil else {
        throw IsolatedVMProtocolError.invalidMessage("stream message requires payload only")
      }
    case .resize:
      guard command == nil, workspaceShares == nil, network == nil,
            payload == nil, let columns = self.columns, let rows = self.rows,
            columns > 0, rows > 0, exitCode == nil, signal == nil, code == nil, message == nil else {
        throw IsolatedVMProtocolError.invalidMessage("resize requires positive columns and rows")
      }
    case .signal:
      guard command == nil, workspaceShares == nil, network == nil,
            payload == nil, exitCode == nil, columns == nil, rows == nil,
            code == nil, message == nil,
            signal == "SIGINT" || signal == "SIGTERM" || signal == "SIGHUP" else {
        throw IsolatedVMProtocolError.invalidMessage("signal is not permitted")
      }
    case .exit:
      guard command == nil, workspaceShares == nil, network == nil,
            payload == nil, exitCode != nil, columns == nil, rows == nil,
            signal == nil, code == nil, message == nil else {
        throw IsolatedVMProtocolError.invalidMessage("exit requires an exitCode")
      }
    case .error:
      guard command == nil, workspaceShares == nil, network == nil,
            payload == nil, exitCode == nil, columns == nil, rows == nil,
            signal == nil, let code = self.code, !code.isEmpty, code.utf8.count <= 128,
            message != nil,
            (message?.utf8.count ?? 0) <= 4096 else {
        throw IsolatedVMProtocolError.invalidMessage("error requires a bounded code and message")
      }
    }
  }
}

/// Incremental decoder for four-byte, big-endian length-prefixed JSON messages.
public struct IsolatedVMFrameDecoder: Sendable {
  private var buffer = Data()

  public init() {}

  public mutating func append(_ bytes: Data) throws -> [IsolatedVMGuestMessage] {
    buffer.append(bytes)
    var messages: [IsolatedVMGuestMessage] = []
    while buffer.count >= 4 {
      let length = Int(buffer[0]) << 24 | Int(buffer[1]) << 16 | Int(buffer[2]) << 8 | Int(buffer[3])
      guard length > 0 else { throw IsolatedVMProtocolError.invalidFrameLength(length) }
      guard length <= IsolatedVMGuestMessage.maximumFrameBytes else {
        throw IsolatedVMProtocolError.frameTooLarge(length)
      }
      guard buffer.count >= 4 + length else { break }
      let json = buffer.subdata(in: 4..<(4 + length))
      buffer.removeSubrange(0..<(4 + length))
      do {
        let message = try JSONDecoder().decode(IsolatedVMGuestMessage.self, from: json)
        try message.validate()
        messages.append(message)
      } catch let error as IsolatedVMProtocolError {
        throw error
      } catch {
        throw IsolatedVMProtocolError.malformedJSON
      }
    }
    return messages
  }

  public var hasIncompleteFrame: Bool { !buffer.isEmpty }
}

public enum IsolatedVMFrameCodec {
  public static func encode(_ message: IsolatedVMGuestMessage) throws -> Data {
    try message.validate()
    let payload = try JSONEncoder().encode(message)
    guard !payload.isEmpty, payload.count <= IsolatedVMGuestMessage.maximumFrameBytes else {
      throw IsolatedVMProtocolError.frameTooLarge(payload.count)
    }
    let length = UInt32(payload.count)
    var frame = Data([
      UInt8((length >> 24) & 0xff),
      UInt8((length >> 16) & 0xff),
      UInt8((length >> 8) & 0xff),
      UInt8(length & 0xff),
    ])
    frame.append(payload)
    return frame
  }
}

/// Rejects replies from a prior launch, a different workspace request, or a replayed sequence.
public struct IsolatedVMGuestReplyValidator: Sendable {
  private let requestId: String
  private let nonce: String
  private var isReady = false
  private var isTerminal = false
  private var lastSequence: UInt64 = 0

  public init(requestId: String, nonce: String) {
    self.requestId = requestId
    self.nonce = nonce
  }

  public mutating func accept(_ message: IsolatedVMGuestMessage) throws {
    try message.validate()
    guard message.requestId == requestId, message.nonce == nonce else {
      throw IsolatedVMProtocolError.invalidMessage("reply belongs to another VM launch")
    }
    if !isReady {
      guard message.kind == .ready, message.sequence == 0 else {
        throw IsolatedVMProtocolError.invalidMessage("guest did not complete the launch handshake")
      }
      isReady = true
      return
    }
    guard !isTerminal, message.sequence == lastSequence + 1 else {
      throw IsolatedVMProtocolError.invalidMessage("guest reply sequence is stale or out of order")
    }
    guard message.kind == .stdout || message.kind == .stderr || message.kind == .exit || message.kind == .error else {
      throw IsolatedVMProtocolError.invalidMessage("guest sent an invalid reply kind")
    }
    lastSequence = message.sequence
    if message.kind == .exit || message.kind == .error { isTerminal = true }
  }
}
