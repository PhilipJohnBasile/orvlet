// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

enum NativeModelTypeAliases {
  static let aliases: [String: String] = [
    "deepseek_v41_text": "deepseek_v41",
    "unlimited_ocr": "unlimited-ocr",
    "NemotronH_Nano_Omni_Reasoning_V3": "nemotron_h_nano_omni",
  ]

  static func canonical(_ modelType: String) -> String {
    aliases[modelType] ?? modelType
  }
}
