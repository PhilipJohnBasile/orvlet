// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import AppKit
import Foundation

public enum HapticPattern: String, Sendable, Equatable {
  case alignment
  case levelChange
  case generic

  var feedbackPattern: NSHapticFeedbackManager.FeedbackPattern {
    switch self {
    case .alignment:
      return .alignment
    case .levelChange:
      return .levelChange
    case .generic:
      return .generic
    }
  }
}

public enum HapticsCommand {
  public static func parsePattern(_ args: [String]) -> HapticPattern? {
    guard args.count == 1 else { return nil }
    return HapticPattern(rawValue: args[0])
  }

  public static func run(_ args: [String]) -> CommandResult {
    guard let pattern = parsePattern(args) else {
      return CommandResult(
        exitCode: 64,
        stderr: "usage: orvlet-mac-kit haptics <alignment|levelChange|generic>\n"
      )
    }
    if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      NSHapticFeedbackManager.defaultPerformer.perform(
        pattern.feedbackPattern,
        performanceTime: .default
      )
    }
    return CommandResult(exitCode: 0)
  }
}
