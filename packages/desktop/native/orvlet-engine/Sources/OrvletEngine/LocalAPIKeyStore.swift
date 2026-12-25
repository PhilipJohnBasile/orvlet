// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: only the key format check is kept; the key is never stored.

import Foundation

/// The engine's access token: 256 random bits as 64 lowercase hexadecimal characters, chosen by
/// Orvlet Main for each engine process and handed over on stdin (specs/orvlet-engine.md).
enum LocalAPIKeyStore {
  static func valid(_ key: String) -> Bool {
    key.utf8.count == 64 && key.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }
}
