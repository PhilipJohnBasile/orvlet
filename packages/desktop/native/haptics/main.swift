// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import AppKit

guard CommandLine.arguments.count == 2 else { exit(64) }
let pattern: NSHapticFeedbackManager.FeedbackPattern
switch CommandLine.arguments[1] {
case "alignment": pattern = .alignment
case "levelChange": pattern = .levelChange
case "generic": pattern = .generic
default: exit(64)
}
if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
    NSHapticFeedbackManager.defaultPerformer.perform(pattern, performanceTime: .default)
}
