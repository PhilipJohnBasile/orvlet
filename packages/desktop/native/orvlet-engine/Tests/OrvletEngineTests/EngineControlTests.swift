// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct EngineControlTests {
  let token = String(repeating: "a1", count: 32)

  @Test func helloCarriesProtocolTokenAndOptions() throws {
    let line = Data(#"{"type":"hello","protocol":1,"token":"\#(token)","options":{"idleUnloadSeconds":60,"promptReuse":false}}"#.utf8)
    let hello = try EngineControl.parseHello(line)
    #expect(hello.token == token)
    #expect(hello.options?.idleUnloadSeconds == 60)
    #expect(hello.options?.promptReuse == false)
  }

  @Test func helloIsRefusedWithABadTokenOrProtocol() {
    for line in [
      #"{"type":"hello","protocol":1,"token":"short"}"#,
      #"{"type":"hello","protocol":1,"token":"\#(String(repeating: "A", count: 64))"}"#,
      #"{"type":"hello","protocol":2,"token":"\#(token)"}"#,
      #"{"type":"request","id":"1","method":"status"}"#,
      #"not json"#,
      #"{"type":"hello","protocol":1,"token":"\#(token)","options":{"idleUnloadSeconds":-1}}"#,
    ] {
      #expect(throws: CoreFailure.self) { try EngineControl.parseHello(Data(line.utf8)) }
    }
  }

  @Test func requestsAreParsedAndBounded() throws {
    let request = try EngineControl.parseRequest(Data(#"{"type":"request","id":"7","method":"load","params":{"model":"m","contextTokens":8192,"kvBits":8}}"#.utf8))
    #expect(request.method == "load")
    let profile = try EngineControl.loadProfile(request.params)
    #expect(profile.context == .tokens(8192))
    #expect(profile.kvPrecision == .int8)
    #expect(throws: CoreFailure.self) { try EngineControl.parseRequest(Data(#"{"type":"request","id":"","method":"x"}"#.utf8)) }
    #expect(throws: CoreFailure.self) {
      try EngineControl.loadProfile(try EngineControl.parseRequest(Data(#"{"type":"request","id":"1","method":"load","params":{"kvBits":3}}"#.utf8)).params)
    }
  }

  @Test func loadWithOtherSettingsReloadsTheLoadedModel() throws {
    let explicit = try EngineControl.loadProfile(
      try EngineControl.parseRequest(Data(#"{"type":"request","id":"2","method":"load","params":{"model":"m","contextTokens":8192,"kvBits":8}}"#.utf8)).params)
    let plain = NativeLoadProfile()
    // Nothing loaded, or another model loaded: load.
    #expect(EngineModelHost.needsReload(loadedID: nil, loadedProfile: nil, requestedID: "m", requested: plain))
    #expect(EngineModelHost.needsReload(loadedID: "other", loadedProfile: plain, requestedID: "m", requested: nil))
    // The same model with the settings a control load names: nothing to do.
    #expect(!EngineModelHost.needsReload(loadedID: "m", loadedProfile: explicit, requestedID: "m", requested: explicit))
    // The same model loaded with other settings than the control load names: reload.
    #expect(EngineModelHost.needsReload(loadedID: "m", loadedProfile: plain, requestedID: "m", requested: explicit))
    #expect(EngineModelHost.needsReload(loadedID: "m", loadedProfile: explicit, requestedID: "m", requested: plain))
    // A loopback API request (no settings) never changes the loaded model's settings.
    #expect(!EngineModelHost.needsReload(loadedID: "m", loadedProfile: explicit, requestedID: "m", requested: nil))
  }

  @Test func lineReaderSplitsChunksAndReportsEnd() throws {
    let pipe = Pipe()
    let reader = LineReader(handle: pipe.fileHandleForReading)
    pipe.fileHandleForWriting.write(Data("{\"a\":1}\n\n{\"b\"".utf8))
    pipe.fileHandleForWriting.write(Data(":2}\n".utf8))
    try pipe.fileHandleForWriting.close()
    #expect(try reader.next() == Data("{\"a\":1}".utf8))
    #expect(try reader.next() == Data("{\"b\":2}".utf8))
    #expect(try reader.next() == nil)
  }
}
