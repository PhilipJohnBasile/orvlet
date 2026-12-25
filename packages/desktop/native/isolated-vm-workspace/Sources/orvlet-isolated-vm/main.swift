import Darwin
import Foundation
@preconcurrency import Virtualization
import OrvletIsolatedVMWorkspace

private enum RunnerFailure: Error, CustomStringConvertible {
  case usage
  case invalidConfiguration(String)
  case unsupportedSystem
  case guestDisconnected
  case handshakeFailed
  case allowlistUnavailable
  case missingEntitlement

  var description: String {
    switch self {
    case .usage:
      return "The isolated VM runner requires an execution request file."
    case let .invalidConfiguration(message):
      return "The isolated VM configuration is invalid: \(message)"
    case .unsupportedSystem:
      return "Virtualization.framework is unavailable or not authorized on this Mac."
    case .guestDisconnected:
      return "The isolated VM guest execution service did not connect."
    case .handshakeFailed:
      return "The isolated VM guest did not complete the expected launch handshake."
    case .allowlistUnavailable:
      return "Network allowlist is not available inside the isolated VM yet; the command was not run."
    case .missingEntitlement:
      return "The isolated VM runner is not signed with the virtualization entitlement, so the VM is unavailable."
    }
  }
}

private struct VMExecutionConfiguration: Decodable {
  let version: Int
  let requestId: String
  let nonce: String
  let kernelPath: String
  let initialRamdiskPath: String
  let workspaceShares: [VMWorkspaceShareConfiguration]
  let network: IsolatedVMNetwork
  let guestPort: UInt32
  let command: IsolatedVMGuestCommand
  let terminal: Bool
  let columns: UInt16?
  let rows: UInt16?
  let connectTimeoutSeconds: UInt16
  /// Optional private file that receives the guest kernel console (diagnostics only; never command input).
  let consoleLogPath: String?

  func validate() throws {
    guard version == IsolatedVMGuestMessage.currentProtocolVersion else {
      throw RunnerFailure.invalidConfiguration("unsupported request version")
    }
    guard UUID(uuidString: requestId) != nil,
          nonce.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil else {
      throw RunnerFailure.invalidConfiguration("request identity is invalid")
    }
    for (label, path) in [("Linux kernel", kernelPath), ("initial ramdisk", initialRamdiskPath)] {
      guard path.hasPrefix("/"), FileManager.default.isReadableFile(atPath: path) else {
        throw RunnerFailure.invalidConfiguration("the configured \(label) is missing or unreadable")
      }
    }
    guard !workspaceShares.isEmpty, workspaceShares.count <= 64 else {
      throw RunnerFailure.invalidConfiguration("workspace shares are missing or exceed the limit")
    }
    guard Set(workspaceShares.map(\.tag)).count == workspaceShares.count,
          Set(workspaceShares.map(\.hostPath)).count == workspaceShares.count,
          Set(workspaceShares.map(\.guestPath)).count == workspaceShares.count else {
      throw RunnerFailure.invalidConfiguration("workspace share tags and paths must be unique")
    }
    for share in workspaceShares {
      var isDirectory: ObjCBool = false
      let resolvedHostPath = share.resolvedHostPath
      let homePath = URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath().standardizedFileURL.path
      guard share.tag.range(of: "^[a-zA-Z0-9._-]{1,64}$", options: .regularExpression) != nil,
            share.hostPath.hasPrefix("/"), share.hostPath.utf8.count <= 4096,
            share.guestPath.hasPrefix("/workspace/"),
            share.guestPath.utf8.count <= 4096,
            URL(fileURLWithPath: share.guestPath).standardizedFileURL.path == share.guestPath,
            resolvedHostPath != "/",
            resolvedHostPath != homePath,
            !homePath.hasPrefix(resolvedHostPath.hasSuffix("/") ? resolvedHostPath : "\(resolvedHostPath)/"),
            FileManager.default.fileExists(atPath: resolvedHostPath, isDirectory: &isDirectory), isDirectory.boolValue else {
        throw RunnerFailure.invalidConfiguration("a configured workspace share is missing or not a directory")
      }
    }
    guard workspaceShares.contains(where: { share in
      command.workingDirectory == share.guestPath || command.workingDirectory.hasPrefix(share.guestPath.hasSuffix("/") ? share.guestPath : "\(share.guestPath)/")
    }) else {
      throw RunnerFailure.invalidConfiguration("the command directory is outside the selected guest workspace")
    }
    guard guestPort > 0, connectTimeoutSeconds > 0, connectTimeoutSeconds <= 300 else {
      throw RunnerFailure.invalidConfiguration("guest connection limits are invalid")
    }
    if terminal {
      guard let columns, let rows, columns > 0, rows > 0 else {
        throw RunnerFailure.invalidConfiguration("terminal dimensions are invalid")
      }
    }
    if let consoleLogPath {
      guard consoleLogPath.hasPrefix("/"), consoleLogPath.utf8.count <= 4096 else {
        throw RunnerFailure.invalidConfiguration("the console log path is invalid")
      }
    }
    if network == .allowlist { throw RunnerFailure.allowlistUnavailable }
  }
}

private struct VMWorkspaceShareConfiguration: Decodable {
  let tag: String
  let hostPath: String
  let guestPath: String
  let readOnly: Bool

  var resolvedHostPath: String { hostPath }

  enum CodingKeys: String, CodingKey {
    case tag
    case hostPath
    case guestPath
    case readOnly
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    tag = try container.decode(String.self, forKey: .tag)
    let suppliedHostPath = try container.decode(String.self, forKey: .hostPath)
    hostPath = URL(fileURLWithPath: suppliedHostPath).resolvingSymlinksInPath().standardizedFileURL.path
    guestPath = try container.decode(String.self, forKey: .guestPath)
    readOnly = try container.decode(Bool.self, forKey: .readOnly)
  }
}

private final class GuestConnectionGate: NSObject, VZVirtioSocketListenerDelegate, VZVirtualMachineDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var accepted: ConnectionBox?
  private var continuation: CheckedContinuation<ConnectionBox, Error>?
  private var timeout: DispatchSourceTimer?
  private var resolved = false

  func listener(
    _ listener: VZVirtioSocketListener,
    shouldAcceptNewConnection connection: VZVirtioSocketConnection,
    from socketDevice: VZVirtioSocketDevice
  ) -> Bool {
    lock.lock()
    guard !resolved, accepted == nil else {
      lock.unlock()
      connection.close()
      return false
    }
    let box = ConnectionBox(connection)
    let continuation = self.continuation
    let timer = timeout
    if continuation != nil {
      resolved = true
      self.continuation = nil
      self.timeout = nil
    } else {
      accepted = box
    }
    lock.unlock()
    if let continuation {
      timer?.cancel()
      continuation.resume(returning: box)
    }
    return true
  }

  func nextConnection(timeoutSeconds: UInt16) async throws -> ConnectionBox {
    try await withCheckedThrowingContinuation { continuation in
      lock.lock()
      if let accepted {
        resolved = true
        self.accepted = nil
        lock.unlock()
        continuation.resume(returning: accepted)
        return
      }
      guard !resolved else {
        lock.unlock()
        continuation.resume(throwing: RunnerFailure.guestDisconnected)
        return
      }
      self.continuation = continuation
      let timer = DispatchSource.makeTimerSource(queue: .global(qos: .userInitiated))
      self.timeout = timer
      timer.schedule(deadline: .now() + .seconds(Int(timeoutSeconds)))
      timer.setEventHandler { [weak self] in self?.finishTimeout() }
      timer.resume()
      lock.unlock()
    }
  }

  // A guest that stops before it connects (a failed init, a kernel that cannot boot) fails the launch at once.
  func guestDidStop(_ virtualMachine: VZVirtualMachine) { finishTimeout() }

  func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) { finishTimeout() }

  private func finishTimeout() {
    lock.lock()
    guard !resolved else {
      lock.unlock()
      return
    }
    resolved = true
    let continuation = self.continuation
    self.continuation = nil
    let timer = self.timeout
    self.timeout = nil
    lock.unlock()
    timer?.cancel()
    continuation?.resume(throwing: RunnerFailure.guestDisconnected)
  }
}

private struct GuestFrameReader {
  private var decoder = IsolatedVMFrameDecoder()
  private var pending: [IsolatedVMGuestMessage] = []

  var hasPending: Bool { !pending.isEmpty }

  mutating func next(from fileDescriptor: Int32) throws -> IsolatedVMGuestMessage {
    while pending.isEmpty {
      var bytes = [UInt8](repeating: 0, count: 64 * 1024)
      let count = bytes.withUnsafeMutableBytes { rawBytes in
        Darwin.read(fileDescriptor, rawBytes.baseAddress, rawBytes.count)
      }
      if count == 0 { throw RunnerFailure.guestDisconnected }
      if count < 0 {
        if errno == EINTR { continue }
        throw POSIXError(.init(rawValue: errno) ?? .EIO)
      }
      pending.append(contentsOf: try decoder.append(Data(bytes.prefix(count))))
    }
    return pending.removeFirst()
  }
}

private final class GuestSocketWriter: @unchecked Sendable {
  private let fileDescriptor: Int32
  private let lock = NSLock()
  // The start message uses sequence 0; every later host message continues from 1.
  private var sequence: UInt64 = 1
  private let requestId: String
  private let nonce: String

  init(fileDescriptor: Int32, requestId: String, nonce: String) {
    self.fileDescriptor = fileDescriptor
    self.requestId = requestId
    self.nonce = nonce
  }

  func send(kind: IsolatedVMGuestMessage.Kind, payload: Data? = nil, columns: UInt16? = nil, rows: UInt16? = nil) throws {
    lock.lock()
    defer { lock.unlock() }
    let message = try IsolatedVMGuestMessage(
      kind: kind,
      requestId: requestId,
      nonce: nonce,
      sequence: sequence,
      payload: payload,
      columns: columns,
      rows: rows
    )
    sequence += 1
    try writeAll(IsolatedVMFrameCodec.encode(message), to: fileDescriptor)
  }
}

private func writeAll(_ data: Data, to fileDescriptor: Int32) throws {
  try data.withUnsafeBytes { bytes in
    guard let baseAddress = bytes.baseAddress else { return }
    var written = 0
    while written < bytes.count {
      let count = Darwin.write(fileDescriptor, baseAddress.advanced(by: written), bytes.count - written)
      if count < 0 {
        if errno == EINTR { continue }
        throw POSIXError(.init(rawValue: errno) ?? .EIO)
      }
      written += count
    }
  }
}

private func writeOutput(_ data: Data, to fileDescriptor: Int32) throws {
  try writeAll(data, to: fileDescriptor)
}

private func currentTerminalSize() -> (columns: UInt16, rows: UInt16)? {
  var size = winsize()
  guard ioctl(STDIN_FILENO, TIOCGWINSZ, &size) == 0, size.ws_col > 0, size.ws_row > 0 else { return nil }
  return (size.ws_col, size.ws_row)
}

private func createVirtualMachine(_ request: VMExecutionConfiguration) throws -> VZVirtualMachine {
  guard VZVirtualMachine.isSupported else { throw RunnerFailure.unsupportedSystem }
  let configuration = VZVirtualMachineConfiguration()
  let minimumCPU = VZVirtualMachineConfiguration.minimumAllowedCPUCount
  let maximumCPU = VZVirtualMachineConfiguration.maximumAllowedCPUCount
  configuration.cpuCount = max(minimumCPU, min(maximumCPU, max(2, ProcessInfo.processInfo.activeProcessorCount / 2)))
  configuration.memorySize = max(
    VZVirtualMachineConfiguration.minimumAllowedMemorySize,
    min(VZVirtualMachineConfiguration.maximumAllowedMemorySize, 2 * 1024 * 1024 * 1024)
  )
  configuration.platform = VZGenericPlatformConfiguration()

  let bootLoader = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: request.kernelPath))
  bootLoader.initialRamdiskURL = URL(fileURLWithPath: request.initialRamdiskPath)
  var commandLine = "rdinit=/orvlet-guest-agent orvlet.vsock_port=\(request.guestPort) orvlet.request_id=\(request.requestId) orvlet.nonce=\(request.nonce)"
  // Network on: the kernel configures the NAT interface with DHCP; off attaches no device at all.
  commandLine += request.network == .on ? " ip=dhcp" : " ip=off"
  if let consoleLogPath = request.consoleLogPath {
    guard FileManager.default.createFile(atPath: consoleLogPath, contents: nil, attributes: [.posixPermissions: 0o600]),
          let output = FileHandle(forWritingAtPath: consoleLogPath),
          let input = FileHandle(forReadingAtPath: "/dev/null") else {
      throw RunnerFailure.invalidConfiguration("the console log file could not be created")
    }
    let console = VZVirtioConsoleDeviceSerialPortConfiguration()
    console.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: input, fileHandleForWriting: output)
    configuration.serialPorts = [console]
    commandLine += " console=hvc0"
  } else {
    commandLine += " quiet"
  }
  bootLoader.commandLine = commandLine
  configuration.bootLoader = bootLoader

  configuration.directorySharingDevices = request.workspaceShares.map { share in
    let directory = VZSharedDirectory(url: URL(fileURLWithPath: share.resolvedHostPath, isDirectory: true), readOnly: share.readOnly)
    let fileSystem = VZVirtioFileSystemDeviceConfiguration(tag: share.tag)
    fileSystem.share = VZSingleDirectoryShare(directory: directory)
    return fileSystem
  }
  configuration.socketDevices = [VZVirtioSocketDeviceConfiguration()]
  if request.network == .on {
    let network = VZVirtioNetworkDeviceConfiguration()
    network.attachment = VZNATNetworkDeviceAttachment()
    configuration.networkDevices = [network]
  }

  do {
    try configuration.validate()
  } catch {
    if "\(error)".contains("com.apple.security.virtualization") { throw RunnerFailure.missingEntitlement }
    throw RunnerFailure.unsupportedSystem
  }
  return VZVirtualMachine(configuration: configuration)
}

private func bridgeGuest(_ connection: VZVirtioSocketConnection, request: VMExecutionConfiguration) throws -> Int32 {
  let socketFD = connection.fileDescriptor
  guard socketFD >= 0 else { throw RunnerFailure.guestDisconnected }
  var reader = GuestFrameReader()
  let first = try reader.next(from: socketFD)
  var validator = IsolatedVMGuestReplyValidator(requestId: request.requestId, nonce: request.nonce)
  try validator.accept(first)
  guard first.kind == .ready else { throw RunnerFailure.handshakeFailed }

  let start = try IsolatedVMGuestMessage(
    kind: .start,
    requestId: request.requestId,
    nonce: request.nonce,
    command: request.command,
    workspaceShares: request.workspaceShares.map { share in
      IsolatedVMWorkspaceShare(tag: share.tag, path: share.guestPath, readOnly: share.readOnly)
    },
    network: request.network,
    columns: request.columns,
    rows: request.rows
  )
  try writeAll(IsolatedVMFrameCodec.encode(start), to: socketFD)

  let writer = GuestSocketWriter(fileDescriptor: socketFD, requestId: request.requestId, nonce: request.nonce)
  var resizeSource: DispatchSourceSignal?
  if request.terminal {
    signal(SIGWINCH, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: SIGWINCH, queue: .global(qos: .userInitiated))
    source.setEventHandler {
      guard let size = currentTerminalSize() else { return }
      try? writer.send(kind: .resize, columns: size.columns, rows: size.rows)
    }
    source.resume()
    resizeSource = source
  }
  defer { resizeSource?.cancel() }
  // The guest terminal echoes and edits lines itself; the host terminal relays bytes unchanged.
  var savedTerminal = termios()
  let rawTerminal = request.terminal && isatty(STDIN_FILENO) == 1 && tcgetattr(STDIN_FILENO, &savedTerminal) == 0
  if rawTerminal {
    var raw = savedTerminal
    cfmakeraw(&raw)
    _ = tcsetattr(STDIN_FILENO, TCSANOW, &raw)
  }
  defer { if rawTerminal { _ = tcsetattr(STDIN_FILENO, TCSANOW, &savedTerminal) } }
  var stdinOpen = true
  while true {
    if reader.hasPending {
      if let code = try handleGuestMessage(try reader.next(from: socketFD), validator: &validator) { return code }
      continue
    }
    var descriptors = [
      pollfd(fd: socketFD, events: Int16(POLLIN), revents: 0),
      pollfd(fd: stdinOpen ? STDIN_FILENO : -1, events: Int16(POLLIN | POLLHUP), revents: 0),
    ]
    let ready = descriptors.withUnsafeMutableBufferPointer { buffer in
      poll(buffer.baseAddress, nfds_t(buffer.count), -1)
    }
    if ready < 0 {
      if errno == EINTR { continue }
      throw POSIXError(.init(rawValue: errno) ?? .EIO)
    }
    if descriptors[1].revents & Int16(POLLIN | POLLHUP) != 0, stdinOpen {
      var input = [UInt8](repeating: 0, count: 64 * 1024)
      let count = input.withUnsafeMutableBytes { rawBytes in
        Darwin.read(STDIN_FILENO, rawBytes.baseAddress, rawBytes.count)
      }
      if count == 0 {
        stdinOpen = false
        try writer.send(kind: .stdinEnd)
      } else if count > 0 {
        try writer.send(kind: .stdin, payload: Data(input.prefix(count)))
      } else if errno != EINTR {
        throw POSIXError(.init(rawValue: errno) ?? .EIO)
      }
    }
    if descriptors[0].revents & Int16(POLLIN | POLLHUP) != 0 {
      if let code = try handleGuestMessage(try reader.next(from: socketFD), validator: &validator) { return code }
    }
  }
}

/// Writes one validated guest reply to the runner's own streams; returns the exit code once the guest finished.
private func handleGuestMessage(
  _ message: IsolatedVMGuestMessage,
  validator: inout IsolatedVMGuestReplyValidator
) throws -> Int32? {
  try validator.accept(message)
  switch message.kind {
  case .stdout:
    try writeOutput(message.payload ?? Data(), to: STDOUT_FILENO)
    return nil
  case .stderr:
    try writeOutput(message.payload ?? Data(), to: STDERR_FILENO)
    return nil
  case .exit:
    return message.exitCode ?? 125
  case .error:
    let diagnostic = "[isolated VM] \(message.message ?? "Guest command failed")\n"
    try writeOutput(Data(diagnostic.utf8), to: STDERR_FILENO)
    return 125
  default:
    throw RunnerFailure.handshakeFailed
  }
}

private final class ConnectionBox: @unchecked Sendable {
  let connection: VZVirtioSocketConnection
  init(_ connection: VZVirtioSocketConnection) { self.connection = connection }
}

/// Stops the VM: waits briefly for the guest's own power-off, then removes the machine.
@MainActor
private func stopVM(_ vm: VZVirtualMachine) async {
  for _ in 0..<50 where vm.state != .stopped && vm.state != .error {
    try? await Task.sleep(nanoseconds: 100_000_000)
  }
  if vm.state != .stopped, vm.canStop { try? await vm.stop() }
}

@MainActor
private func runVM(_ request: VMExecutionConfiguration) async throws -> Int32 {
  try request.validate()
  let vm = try createVirtualMachine(request)
  let gate = GuestConnectionGate()
  vm.delegate = gate
  guard let socketDevice = vm.socketDevices.first as? VZVirtioSocketDevice else { throw RunnerFailure.unsupportedSystem }
  let listener = VZVirtioSocketListener()
  listener.delegate = gate
  socketDevice.setSocketListener(listener, forPort: request.guestPort)

  // Termination of the runner (task stop, terminal close) removes the VM with the process; SIGTERM
  // and SIGHUP first stop the machine so no guest outlives its command.
  installStopSignalHandlers(vm)
  do {
    try await vm.start()
  } catch {
    if "\(error)".contains("com.apple.security.virtualization") { throw RunnerFailure.missingEntitlement }
    throw RunnerFailure.unsupportedSystem
  }
  let box: ConnectionBox
  do {
    box = try await gate.nextConnection(timeoutSeconds: request.connectTimeoutSeconds)
  } catch {
    await stopVM(vm)
    throw error
  }
  let result: Int32
  do {
    result = try await Task.detached { try bridgeGuest(box.connection, request: request) }.value
  } catch {
    box.connection.close()
    await stopVM(vm)
    throw error
  }
  box.connection.close()
  await stopVM(vm)
  return result
}

@MainActor private var stopSignalSources: [DispatchSourceSignal] = []

@MainActor
private func installStopSignalHandlers(_ vm: VZVirtualMachine) {
  for stopSignal in [SIGTERM, SIGHUP, SIGINT] {
    signal(stopSignal, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: stopSignal, queue: .main)
    source.setEventHandler {
      MainActor.assumeIsolated {
        if vm.canStop {
          vm.stop { _ in Darwin.exit(Int32(128) + stopSignal) }
        } else {
          Darwin.exit(Int32(128) + stopSignal)
        }
      }
    }
    source.resume()
    stopSignalSources.append(source)
  }
}

@main
private struct IsolatedVMRunner {
  static func main() async {
    guard CommandLine.arguments.count == 2 else {
      await fail(RunnerFailure.usage)
      return
    }
    let configPath = CommandLine.arguments[1]
    do {
      let configURL = URL(fileURLWithPath: configPath)
      let resourceValues = try configURL.resourceValues(forKeys: [.isSymbolicLinkKey, .fileSizeKey])
      let attributes = try FileManager.default.attributesOfItem(atPath: configURL.path)
      let permissions = (attributes[.posixPermissions] as? NSNumber)?.intValue ?? 0o777
      let ownerID = (attributes[.ownerAccountID] as? NSNumber)?.uint32Value
      guard resourceValues.isSymbolicLink != true,
            let fileSize = resourceValues.fileSize, fileSize > 0, fileSize <= 1_048_576,
            permissions & 0o077 == 0, ownerID == Darwin.getuid() else {
        throw RunnerFailure.invalidConfiguration("the private request file is unsafe or exceeds its size limit")
      }
      let data = try Data(contentsOf: configURL)
      // The request carries the launch nonce; it is not needed on disk once read.
      try? FileManager.default.removeItem(at: configURL)
      let request = try JSONDecoder().decode(VMExecutionConfiguration.self, from: data)
      let exitCode = try await runVM(request)
      Darwin.exit(Int32(max(0, min(255, exitCode))))
    } catch {
      await fail(error)
    }
  }

  private static func fail(_ error: Error) async {
    let message: String
    switch error {
    case let failure as RunnerFailure:
      message = failure.description
    case let protocolError as IsolatedVMProtocolError:
      message = protocolError.description
    case is DecodingError:
      message = "The isolated VM configuration is invalid."
    default:
      message = "The isolated VM command could not start."
    }
    try? writeOutput(Data("[isolated VM] \(message)\n".utf8), to: STDERR_FILENO)
    Darwin.exit(125)
  }
}
