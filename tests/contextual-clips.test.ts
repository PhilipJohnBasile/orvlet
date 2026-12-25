import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_CONTEXTUAL_CLIPS,
  parseClipPlaceholders,
  renderClipWithValues,
  filterContextualClips,
} from "../packages/shared/src/contextualClips.js";
import { ContextualClipsService } from "../packages/services/src/clips/contextualClipsService.js";

test("DEFAULT_CONTEXTUAL_CLIPS provides required starter clips", () => {
  assert.ok(DEFAULT_CONTEXTUAL_CLIPS.length >= 4);
  const scopes = new Set(DEFAULT_CONTEXTUAL_CLIPS.map((c) => c.scope));
  assert.ok(scopes.has("terminal"));
  assert.ok(scopes.has("editor"));
  assert.ok(scopes.has("global"));
});

test("parseClipPlaceholders: extracts indexed and named placeholders", () => {
  const content = "git checkout -b ${1:branch_name} && echo ${2:message}";
  const placeholders = parseClipPlaceholders(content);
  assert.equal(placeholders.length, 2);
  assert.equal(placeholders[0].index, 1);
  assert.equal(placeholders[0].placeholder, "branch_name");
  assert.equal(placeholders[1].index, 2);
  assert.equal(placeholders[1].placeholder, "message");
});

test("renderClipWithValues: replaces placeholders with user values or defaults", () => {
  const content = "curl -X POST '${1:http://localhost:3000}' -d '${2:payload}'";
  // With defaults
  const renderedDefault = renderClipWithValues(content, {});
  assert.equal(renderedDefault, "curl -X POST 'http://localhost:3000' -d 'payload'");

  // With user values
  const renderedCustom = renderClipWithValues(content, {
    "http://localhost:3000": "https://api.example.com",
    payload: '{"ok": true}',
  });
  assert.equal(renderedCustom, "curl -X POST 'https://api.example.com' -d '{\"ok\": true}'");
});

test("filterContextualClips: filters by scope, language, and query", () => {
  const terminalClips = filterContextualClips(DEFAULT_CONTEXTUAL_CLIPS, undefined, "terminal");
  assert.ok(terminalClips.every((c) => c.scope === "terminal" || c.scope === "global"));

  const queryClips = filterContextualClips(DEFAULT_CONTEXTUAL_CLIPS, "git");
  assert.ok(queryClips.length > 0);
  assert.ok(queryClips.every((c) => c.title.toLowerCase().includes("git") || c.content.includes("git")));
});

test("ContextualClipsService: manages disk persistence and CRUD", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "orvlet-clips-test-"));
  const storagePath = join(tmp, "clips.json");

  try {
    const service = new ContextualClipsService(storagePath);
    const initial = await service.getClips();
    assert.equal(initial.length, DEFAULT_CONTEXTUAL_CLIPS.length);

    // Create custom clip
    const created = await service.createClip({
      title: "Custom Test Clip",
      content: "echo ${1:hello}",
      scope: "terminal",
      language: "bash",
      executeOnTerminalInsert: true,
    });
    assert.ok(created.id.startsWith("clip-"));

    const retrieved = await service.getClip(created.id);
    assert.equal(retrieved?.title, "Custom Test Clip");

    // Resolve insertion
    const resolved = await service.resolveClipInsertion(created.id, { hello: "world" });
    assert.equal(resolved.text, "echo world");
    // Inserting never runs a clip (specs/terminal-workbench.md, "Clips").
    assert.equal(resolved.shouldExecute, false);

    // Update clip
    const updated = await service.updateClip(created.id, {
      title: "Updated Title",
    });
    assert.equal(updated.title, "Updated Title");

    // Remove clip
    const removed = await service.removeClip(created.id);
    assert.equal(removed, true);
    const afterRemove = await service.getClip(created.id);
    assert.equal(afterRemove, undefined);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
