// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

extension EngineModelHost {
  private func templateBase(_ id: String) async throws -> (EngineCatalogEntry, EngineChatTemplateBase) {
    guard let entry = await entry(id), entry.kind == "chat" else {
      throw CoreFailure(code: "model_not_found", message: "Choose a chat model present in this Mac's Library.")
    }
    return (entry, try await EngineChatTemplateBase.read(entry))
  }

  func chatTemplateView(_ id: String) async throws -> EngineChatTemplateView {
    let (_, base) = try await templateBase(id)
    let record = try await chatTemplates.read(base)
    let binding = try base.binding(record?.overrides ?? .init())
    let slot = slots[id]
    let resident = await slot?.engine.residentModel()
    let stillResident = slot.map { slots[id]?.identity == $0.identity && slots[id]?.engine === $0.engine } ?? false
    let installedActive = record?.overrides.isEmpty != false ? binding.digest : nil
    let active = stillResident ? (resident?.chatTemplate?.digest ?? installedActive) : nil
    return .init(model: id, format: base.format, revision: record?.revision ?? 0,
      baseFingerprint: base.fingerprint, installed: base.installed, overrides: record?.overrides ?? .init(),
      savedDigest: binding.digest, activeDigest: active,
      requiresReload: stillResident && active != binding.digest,
      baseChanged: record.map { !$0.overrides.isEmpty && $0.baseFingerprint != base.fingerprint } ?? false)
  }

  private func checkTemplateEdit(_ base: EngineChatTemplateBase, _ edit: EngineChatTemplateEdit) async throws {
    try edit.overrides.validate()
    let current = try await chatTemplates.read(base)
    guard edit.expectedRevision == (current?.revision ?? 0), edit.baseFingerprint == base.fingerprint else {
      throw CoreFailure(code: "conflict", message: "The model or template changed. Refresh before saving; your draft has been kept.")
    }
  }

  func previewChatTemplate(_ id: String, edit: EngineChatTemplateEdit) async throws -> EngineChatTemplatePreview {
    let (entry, base) = try await templateBase(id)
    try await checkTemplateEdit(base, edit)
    let binding = try base.binding(edit.overrides)
    var result = try await ChatTemplateValidation.validate(.init(modelPath: base.path, format: base.format,
      sources: binding.sources, checkTools: entry.capabilities?.contains("tools") == true))
    // Validation is an async process boundary: reject a replaced tokenizer or concurrent save.
    let (_, currentBase) = try await templateBase(id)
    try await checkTemplateEdit(currentBase, edit)
    result.digest = binding.digest
    return result
  }

  func saveChatTemplate(_ id: String, edit: EngineChatTemplateEdit, reset: Bool = false) async throws -> EngineChatTemplateView {
    try await acquire()
    defer { release() }
    let (_, base) = try await templateBase(id)
    let accepted = reset ? EngineChatTemplateEdit(expectedRevision: edit.expectedRevision,
      baseFingerprint: edit.baseFingerprint, overrides: .init()) : edit
    try await checkTemplateEdit(base, accepted)
    // Reset can always recover a valid record, even when the new installed template cannot render.
    if !reset { _ = try await previewChatTemplate(id, edit: accepted) }
    let (_, currentBase) = try await templateBase(id)
    _ = try await chatTemplates.save(currentBase, edit: accepted)
    return try await chatTemplateView(id)
  }

  /// Called once under the model load gate. The binding and all cache keys are immutable afterward.
  func bindChatTemplate(_ selected: LocalMLXModel, entry: EngineCatalogEntry) async throws -> LocalMLXModel {
    guard try await chatTemplates.hasOverrides(model: entry.id, format: entry.format) else { return selected }
    let base = try await EngineChatTemplateBase.read(entry)
    let binding = try await chatTemplates.binding(base)
    var result = selected
    result.chatTemplate = binding
    result.identity += "/template/" + binding.digest
    return result
  }
}
