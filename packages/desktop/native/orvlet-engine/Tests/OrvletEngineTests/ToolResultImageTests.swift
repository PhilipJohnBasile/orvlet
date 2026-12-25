// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import OrvletEngine

/// Images inside tool results (row 2163) and Responses `input_image` parts (row 2263), at the
/// request-parsing layer (specs/orvlet-engine-vision.md). A tool result's images are hoisted into a
/// user turn because chat templates read images there; Responses `input_image` becomes the OpenAI
/// `image_url` part the vision parser already embeds.
@Suite struct ToolResultImageTests {
  private func body(_ object: [String: Any]) throws -> Data { try JSONSerialization.data(withJSONObject: object) }
  private func refusal(_ body: () throws -> Any) -> String {
    do { _ = try body(); return "accepted" } catch { return String(describing: error) }
  }

  // MARK: Row 2163 — images in tool results

  @Test func anthropicToolResultImagesAreHoistedIntoAUserTurn() throws {
    let red = visionTestImage(red: 0.9, green: 0.05, blue: 0.05, text: "SHOT")
    let block: [String: Any] = ["type": "image", "source": ["type": "base64", "media_type": "image/png",
      "data": red.base64EncodedString()]]
    let request = try LocalAPIRequest(body: body(["max_tokens": 16, "messages": [
      ["role": "user", "content": "take a screenshot"],
      ["role": "assistant", "content": [["type": "tool_use", "id": "t1", "name": "screenshot", "input": [:]]]],
      ["role": "user", "content": [["type": "tool_result", "tool_use_id": "t1", "content": [block]]]],
    ]]), anthropic: true)
    let messages = request.inference.messages
    #expect(messages.map(\.role) == [.user, .assistant, .tool, .user])
    // The tool turn keeps its text and a note; the images move to the following user turn.
    #expect(messages[2].images.isEmpty)
    #expect(messages[2].content.contains("image"))
    #expect(messages[3].images.count == 1)
    #expect(messages[3].images[0].mediaType == "image/png")
    #expect(EngineImageInput.hasImages(request.inference))
  }

  @Test func openAIToolMessageImagesAreHoistedIntoAUserTurn() throws {
    let blue = visionTestImage(red: 0.05, green: 0.1, blue: 0.9, text: nil)
    let request = try LocalAPIRequest(body: body(["messages": [
      ["role": "user", "content": "look"],
      ["role": "assistant", "content": "", "tool_calls": [["id": "c1", "type": "function",
        "function": ["name": "shot", "arguments": "{}"]]]],
      ["role": "tool", "tool_call_id": "c1", "content": [
        ["type": "text", "text": "here it is"],
        ["type": "image_url", "image_url": ["url": visionDataURL(blue)]]]],
    ]]), anthropic: false)
    let messages = request.inference.messages
    #expect(messages.map(\.role) == [.user, .assistant, .tool, .user])
    #expect(messages[2].images.isEmpty)
    #expect(messages[2].content.contains("here it is"))
    #expect(messages[3].images.count == 1)
    #expect(messages[3].images[0].mediaType == "image/png")
  }

  @Test func toolResultAudioAndOtherMediaAreStillRefused() {
    let audio: [String: Any] = ["type": "input_audio", "input_audio": ["data": "AA==", "format": "wav"]]
    #expect(refusal {
      try LocalAPIRequest(body: body(["max_tokens": 16, "messages": [
        ["role": "user", "content": "go"],
        ["role": "assistant", "content": [["type": "tool_use", "id": "t1", "name": "s", "input": [:]]]],
        ["role": "user", "content": [["type": "tool_result", "tool_use_id": "t1", "content": [audio]]]],
      ]]), anthropic: true)
    }.contains("tool_result"))
  }

  // MARK: Row 2263 — Responses input_image

  @Test func responsesInputImageInUserMessageEmbeds() throws {
    let png = visionTestImage(width: 64, height: 64, text: nil)
    let translated = try ResponsesAPI.translate([
      "model": "m", "store": false, "input": [
        ["role": "user", "content": [
          ["type": "input_text", "text": "what color?"],
          ["type": "input_image", "image_url": visionDataURL(png), "detail": "low"],
        ]],
      ],
    ])
    let bodyObject = translated.body
    let data = try JSONSerialization.data(withJSONObject: bodyObject)
    let request = try LocalAPIRequest(body: data, anthropic: false)
    let message = try #require(request.inference.messages.first)
    #expect(message.content == "what color?")
    #expect(message.images.count == 1)
    #expect(message.images[0].detail == .low)
    #expect(message.images[0].mediaType == "image/png")
  }

  @Test func responsesInputImageInFunctionCallOutputEmbeds() throws {
    let png = visionTestImage(width: 64, height: 64, red: 0.1, green: 0.8, blue: 0.1, text: nil)
    let translated = try ResponsesAPI.translate([
      "model": "m", "store": false, "input": [
        ["role": "user", "content": "what color?"],
        ["type": "function_call", "call_id": "c1", "name": "shot", "arguments": "{}"],
        ["type": "function_call_output", "call_id": "c1", "output": [
          ["type": "input_text", "text": "the screenshot:"],
          ["type": "input_image", "image_url": visionDataURL(png)],
        ]],
      ],
    ])
    let data = try JSONSerialization.data(withJSONObject: translated.body)
    let request = try LocalAPIRequest(body: data, anthropic: false)
    // The tool output's image is hoisted into a user turn, alongside the tool result's text.
    let messages = request.inference.messages
    #expect(messages.map(\.role) == [.user, .assistant, .tool, .user])
    #expect(messages[3].images.count == 1)
    #expect(messages[3].images[0].mediaType == "image/png")
  }

  @Test func responsesRemoteImageURLIsRefusedNotFetched() {
    #expect(refusal {
      try ResponsesAPI.translate([
        "input": [["role": "user", "content": [["type": "input_image", "image_url": "https://example.com/a.png"]]]],
      ])
    }.contains("accepted"), "a remote URL translates; the request parser refuses to fetch it")
    // The request parser is what refuses the fetch, with the engine's standard wording.
    let translated = try? ResponsesAPI.translate([
      "input": [["role": "user", "content": [["type": "input_image", "image_url": "https://example.com/a.png"]]]],
    ])
    let data = translated.flatMap { try? JSONSerialization.data(withJSONObject: $0.body) }
    #expect(refusal { try LocalAPIRequest(body: try #require(data), anthropic: false) }.contains("not fetched"))
  }

  @Test func responsesInputFilePartIsRefused() {
    #expect(refusal {
      try ResponsesAPI.translate([
        "input": [["role": "user", "content": [["type": "input_file", "file_url": "x"]]]],
      ])
    }.contains("input_image"))
  }
}
