// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 3356 pure-CPU phase: the Inkling-2 DSpark serving bridge must admit
// temp > 0 only with the sampled feature, enabledTools only with the tool
// protocol, JSON response formats only with the JSON matcher, and a
// thinkingBudget only with the thinking-budget feature. Greedy requests
// without those features stay on the lossless greedy path.

import Foundation
import Testing

@testable import OrvletEngine

@Suite(.serialized) struct Inkling2DSparkAdmissionRow3356Tests {
  private static let tool = LocalToolDefinition(
    name: "get_weather",
    description: "Weather for a city",
    parameters: Data(#"{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}"#.utf8),
  )

  private func baseRequest() -> LocalInferenceRequest {
    LocalInferenceRequest(
      messages: [.init(role: .user, content: "Weather in Paris?")],
      tools: [],
      toolChoice: .auto,
      parallelTools: false,
      maxTokens: 32,
      temperature: 0,
    )
  }

  private func withDSparkEnabled<T>(_ body: () -> T) -> T {
    setenv("ORVLET_INKLING2_DSPARK", "1", 1)
    defer { unsetenv("ORVLET_INKLING2_DSPARK") }
    return body()
  }

  @Test func greedyRequestIsAcceptedWithoutAgentFeatures() {
    withDSparkEnabled {
      #expect(NativeInkling2ServingBridge.accepts(baseRequest()))
      #expect(NativeInkling2ServingBridge.acceptsProductionAgent(baseRequest(), features: []))
    }
  }

  @Test func sampledTemperatureRequiresTheSampledFeature() {
    withDSparkEnabled {
      var request = baseRequest()
      request.temperature = 0.7
      #expect(!NativeInkling2ServingBridge.acceptsProductionAgent(request, features: []))
      #expect(NativeInkling2ServingBridge.acceptsProductionAgent(request, features: [.sampled]))
      // The greedy entry point never consumes sampled rows.
      #expect(!NativeInkling2ServingBridge.accepts(request))
    }
  }

  @Test func enabledToolsRequireTheToolProtocolFeature() {
    withDSparkEnabled {
      let request = LocalInferenceRequest(
        messages: [.init(role: .user, content: "Weather in Paris?")],
        tools: [Self.tool],
        toolChoice: .auto,
        parallelTools: false,
        maxTokens: 32,
        temperature: 0,
      )
      #expect(!NativeInkling2ServingBridge.acceptsProductionAgent(request, features: []))
      #expect(NativeInkling2ServingBridge.acceptsProductionAgent(request, features: [.toolProtocol]))
      // A named tool choice with no enabled tools is refused outright.
      let required = LocalInferenceRequest(
        messages: [.init(role: .user, content: "Weather in Paris?")],
        tools: [],
        toolChoice: .named("get_weather"),
        parallelTools: false,
        maxTokens: 32,
        temperature: 0,
      )
      #expect(!NativeInkling2ServingBridge.acceptsProductionAgent(required, features: [.toolProtocol]))
    }
  }

  @Test func jsonResponseFormatRequiresTheJsonMatcherFeature() {
    withDSparkEnabled {
      var request = baseRequest()
      request.responseFormat = .jsonObject
      #expect(!NativeInkling2ServingBridge.acceptsProductionAgent(request, features: []))
      #expect(NativeInkling2ServingBridge.acceptsProductionAgent(request, features: [.jsonMatcher]))
    }
  }

  @Test func thinkingBudgetRequiresTheThinkingBudgetFeature() {
    withDSparkEnabled {
      var request = baseRequest()
      request.thinkingBudget = 128
      #expect(!NativeInkling2ServingBridge.acceptsProductionAgent(request, features: []))
      #expect(NativeInkling2ServingBridge.acceptsProductionAgent(request, features: [.thinkingBudget]))
      // A negative budget is refused even with the feature.
      request.thinkingBudget = -1
      #expect(!NativeInkling2ServingBridge.acceptsProductionAgent(request, features: [.thinkingBudget]))
    }
  }

  @Test func admissionIsClosedWhenTheDSparkFlagIsOff() {
    // envFlagNotZero defaults to enabled when unset; "off" is an explicit "0".
    setenv("ORVLET_INKLING2_DSPARK", "0", 1)
    defer { unsetenv("ORVLET_INKLING2_DSPARK") }
    #expect(!NativeInkling2ServingBridge.accepts(baseRequest()))
    #expect(!NativeInkling2ServingBridge.acceptsProductionAgent(baseRequest(), features: [.sampled]))
  }
}
