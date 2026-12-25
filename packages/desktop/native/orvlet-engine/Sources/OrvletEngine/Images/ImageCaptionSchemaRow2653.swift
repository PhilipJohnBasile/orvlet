// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Structured JSON captions (row 2653, specs/orvlet-engine-images.md, "Structured JSON captions").
// A family that was trained on structured JSON prompts reports the shape its prompt must have in its
// catalog `imageOptions.structuredCaption`; Orvlet builds a form from it and sends the compact JSON as
// the prompt. The schema is written in the small JSON-Schema subset from
// `packages/shared/src/engine-image-structured-caption.ts`; nothing is inferred from a model name.
//
// FLUX.2 was trained with structured JSON prompts (Black Forest Labs' FLUX.2 prompting guide), and the
// engine's Klein pipeline encodes the prompt text unchanged, so the schema is reported for that family
// only. FLUX.1 and Stable Diffusion get no schema and keep the plain text prompt.

import Foundation

/// One node of a caption schema. A final class, not a struct: `items` and `properties` hold nodes of
/// the same type, which a value type cannot nest. `enum` is a Swift keyword, so the values are stored
/// as `values` and encoded under the schema's key.
final class ImageCaptionSchema: Codable, Equatable, @unchecked Sendable {
  let type: String
  let title: String?
  let description: String?
  let properties: [String: ImageCaptionSchema]?
  let required: [String]?
  let items: ImageCaptionSchema?
  let minItems: Int?
  let maxItems: Int?
  let values: [String]?
  let minLength: Int?
  let maxLength: Int?
  let minimum: Double?
  let maximum: Double?

  init(type: String, title: String? = nil, description: String? = nil, properties: [String: ImageCaptionSchema]? = nil,
    required: [String]? = nil, items: ImageCaptionSchema? = nil, minItems: Int? = nil, maxItems: Int? = nil,
    values: [String]? = nil, minLength: Int? = nil, maxLength: Int? = nil, minimum: Double? = nil, maximum: Double? = nil) {
    self.type = type
    self.title = title
    self.description = description
    self.properties = properties
    self.required = required
    self.items = items
    self.minItems = minItems
    self.maxItems = maxItems
    self.values = values
    self.minLength = minLength
    self.maxLength = maxLength
    self.minimum = minimum
    self.maximum = maximum
  }

  enum CodingKeys: String, CodingKey {
    case type, title, description, properties, required, items, minItems, maxItems, minLength, maxLength, minimum, maximum
    case values = "enum"
  }

  /// Two schemas are equal when they encode to the same JSON: every node is compared by its shape.
  static func == (lhs: ImageCaptionSchema, rhs: ImageCaptionSchema) -> Bool {
    (try? JSONEncoder().encode(lhs)) == (try? JSONEncoder().encode(rhs))
  }

  /// A leaf that takes a free sentence.
  static func sentence(_ title: String, _ description: String, maxLength: Int = 300) -> ImageCaptionSchema {
    .init(type: "string", title: title, description: description, maxLength: maxLength)
  }

  static func choice(_ title: String, _ description: String, _ values: [String]) -> ImageCaptionSchema {
    .init(type: "string", title: title, description: description, values: values)
  }

  static func object(_ title: String, _ description: String, _ properties: [String: ImageCaptionSchema],
    required: [String] = []) -> ImageCaptionSchema {
    .init(type: "object", title: title, description: description, properties: properties, required: required)
  }

  static func list(_ title: String, _ description: String, of items: ImageCaptionSchema, maxItems: Int) -> ImageCaptionSchema {
    .init(type: "array", title: title, description: description, items: items, minItems: 1, maxItems: maxItems)
  }
}

/// What a catalog entry reports in `imageOptions.structuredCaption`.
struct ImageStructuredCaption: Codable, Equatable, Sendable {
  /// Always `json`; the form only knows this format.
  var format: String = "json"
  var schema: ImageCaptionSchema
  /// Longest compact JSON text the model takes; the engine's prompt limit is 4000 characters.
  var maxCharacters: Int?
}

enum ImageCaptionSchemasRow2653 {
  /// The FLUX.2 prompt shape: the scene, the objects in it and their layout, and the style.
  static let flux2 = ImageStructuredCaption(
    schema: .object("Structured caption", "Describe the image as JSON: what is in it, where it sits and how it looks.",
      [
        "scene": .sentence("Scene", "The place and moment in one sentence.", maxLength: 400),
        "objects": .list("Objects", "What the image shows, most important first.",
          of: .object("Object", "One thing in the image.",
            [
              "name": .sentence("Name", "What the object is.", maxLength: 80),
              "description": .sentence("Description", "Its look, material and state.", maxLength: 200),
              "position": .choice("Position", "Where it sits in the frame.",
                ["left", "center", "right", "foreground", "background"]),
            ],
            required: ["name"]),
          maxItems: 8),
        "layout": .object("Layout", "How the frame is arranged.",
          [
            "framing": .choice("Framing", "How much of the scene the camera takes in.",
              ["close-up", "medium shot", "wide shot"]),
            "composition": .sentence("Composition", "Placement and balance in one sentence.", maxLength: 200),
          ],
          required: ["framing"]),
        "style": .object("Style", "How the image is made and how it feels.",
          [
            "medium": .choice("Medium", "The kind of picture.",
              ["photograph", "illustration", "3d render", "painting"]),
            "lighting": .choice("Lighting", "The main light.",
              ["natural light", "studio light", "golden hour", "night"]),
            "mood": .sentence("Mood", "The feeling the image should give.", maxLength: 80),
            "color_palette": .sentence("Colour palette", "The colours that dominate.", maxLength: 120),
          ],
          required: ["medium", "lighting"]),
      ],
      required: ["scene", "style"]),
    maxCharacters: 3800)
}
