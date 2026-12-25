// Run with: pnpm exec tsx --test tests/internal-references.test.ts
// specs/internal-references.md: parsing of task://, knowledge:// and file:// references, workspace
// containment, the transcript's scope, and the Host's knowledge document resolution.
import assert from "node:assert/strict";
import { link, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  formatKnowledgeReference,
  formatTaskReference,
  isPathInsideRoot,
  parseInternalReference,
} from "../packages/shared/src/internal-references.ts";
import {
  decodeInternalReferenceHref,
  encodeInternalReferenceHref,
  resolveInternalReferenceLink,
} from "../packages/ui/src/lib/internalReferenceLinks.ts";
import {
  findKnowledgeDocument,
  readKnowledgeDocument,
  readKnowledgeDocumentForAgent,
} from "../packages/services/src/knowledge/knowledgeDocumentRead.ts";
import type { StoredKnowledgeCollection, StoredKnowledgeIndex } from "../packages/services/src/knowledge/knowledgeStore.ts";

function ok(raw: string) {
  const parsed = parseInternalReference(raw);
  assert.ok(parsed.ok, parsed.ok ? "" : "error" in parsed ? parsed.error : "not a reference");
  return parsed.reference;
}

function refused(raw: string, pattern: RegExp) {
  const parsed = parseInternalReference(raw);
  assert.equal(parsed.ok, false);
  assert.ok(!parsed.ok && "error" in parsed && pattern.test(parsed.error), raw);
}

test("references parse into task, knowledge and file forms", () => {
  assert.deepEqual(ok("task://sess_abc-123"), { kind: "task", sessionId: "sess_abc-123" });
  assert.deepEqual(ok(formatTaskReference("sess_x")), { kind: "task", sessionId: "sess_x" });
  assert.deepEqual(ok("knowledge://handbook/Users/me/handbook/intro.md"), {
    kind: "knowledge",
    collection: "handbook",
    documentPath: "/Users/me/handbook/intro.md",
  });
  assert.deepEqual(ok(formatKnowledgeReference("Team notes", "/Users/me/a b.md")), {
    kind: "knowledge",
    collection: "Team notes",
    documentPath: "/Users/me/a b.md",
  });
  assert.deepEqual(ok("file:///Users/me/project/src/app.ts"), { kind: "file", path: "/Users/me/project/src/app.ts" });
  assert.deepEqual(ok("file://localhost/tmp/x%20y.txt"), { kind: "file", path: "/tmp/x y.txt" });
  const plain = parseInternalReference("/Users/me/project/a.ts");
  assert.ok(!plain.ok && "notReference" in plain);
});

test("malformed or escaping references are refused", () => {
  refused("task://", /task:\/\/<session id>/);
  refused("task://../../etc", /task:\/\/<session id>/);
  refused("task://a%2Fb", /task:\/\/<session id>/);
  refused("knowledge://handbook", /knowledge:\/\/<collection>/);
  refused("knowledge://handbook/../../etc/passwd", /\. or \.\. parts/);
  refused("knowledge://h/a%2F..%2Fb", /\. or \.\. parts/);
  refused("file://evil.example/etc/passwd", /this machine/);
  refused("file:///Users/me/project/../../etc/passwd", /\. or \.\. parts|valid file/);
  refused("file:///a\u0000b", /control characters/);
  refused(`task://${"a".repeat(5_000)}`, /too long/);
});

test("workspace containment compares whole path segments", () => {
  assert.ok(isPathInsideRoot("/w/project/src/a.ts", "/w/project"));
  assert.ok(isPathInsideRoot("/w/project", "/w/project/"));
  assert.ok(!isPathInsideRoot("/w/project-other/a.ts", "/w/project"));
  assert.ok(!isPathInsideRoot("/w/a.ts", "/w/project"));
});

test("transcript links stay in the conversation's own workspace", () => {
  assert.deepEqual(resolveInternalReferenceLink("task://sess_1", { workspacePath: "/w/p", workspaceIdentity: "id-1" }), {
    kind: "task",
    sessionId: "sess_1",
    workspacePath: "/w/p",
    workspaceIdentity: "id-1",
  });
  assert.equal(resolveInternalReferenceLink("task://sess_1", {}), null);
  assert.deepEqual(resolveInternalReferenceLink("knowledge://h/Users/me/a.md", { workspacePath: "/w/p" }), {
    kind: "knowledgeDocument",
    path: "/Users/me/a.md",
    collection: "h",
  });
  // Remote conversations have no knowledge collections.
  assert.equal(resolveInternalReferenceLink("knowledge://h/a.md", { workspacePath: "/w", workspaceRemoteSessionId: "r1" }), null);
  assert.equal(resolveInternalReferenceLink("knowledge://h/a.md", { workspacePath: "/w", workspaceIdentity: "remote:ssh:host:/w" }), null);
  // The Markdown sanitizer drops unknown schemes, so the link travels as a same-page fragment.
  const carried = encodeInternalReferenceHref("task://sess_1");
  assert.ok(carried?.startsWith("#") && new URL(carried, "http://x.example").hash === carried);
  assert.equal(decodeInternalReferenceHref(carried!), "task://sess_1");
  assert.equal(encodeInternalReferenceHref("https://example.com"), null);
  assert.equal(decodeInternalReferenceHref("#heading"), "#heading");
  // file:// and plain links are left to the workspace file links.
  assert.equal(resolveInternalReferenceLink("file:///w/p/a.ts", { workspacePath: "/w/p" }), null);
  assert.equal(resolveInternalReferenceLink("https://example.com", { workspacePath: "/w/p" }), null);
});

test("the Host reads an indexed knowledge document visible from the workspace and refuses secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-knowledge-ref-"));
  try {
    await mkdir(join(root, "docs", "guide"), { recursive: true });
    await writeFile(join(root, "docs", "guide", "intro.md"), "# Intro\nHello from the handbook.\n");
    await writeFile(join(root, "docs", ".env"), "TOKEN=secret\n");
    const collection: StoredKnowledgeCollection = {
      id: "kc_12345678",
      name: "Handbook",
      description: "",
      scope: "workspace",
      workspaceKey: "/w/project",
      sources: [{ path: join(root, "docs"), kind: "folder" }],
      createdAt: 1,
      updatedAt: 1,
    };
    const file = (path: string, kind: "text" | "pdf" = "text", chunks: StoredKnowledgeIndex["files"][number]["chunks"] = []) => ({
      path,
      size: 1,
      mtimeMs: 1,
      sha256: "0".repeat(64),
      kind,
      chunks,
    });
    const index: StoredKnowledgeIndex = {
      schemaVersion: 1,
      chunkingVersion: 1,
      collectionId: collection.id,
      indexedAt: 1,
      files: [
        file(join(root, "docs", "guide", "intro.md")),
        file(join(root, "docs", ".env")),
        file(join(root, "docs", "manual.pdf"), "pdf", [
          { text: "Second page", startLine: 1, endLine: 1, page: 2 },
          { text: "First page", startLine: 1, endLine: 1, page: 1 },
        ]),
      ],
      skipped: [],
    };
    const read = await readKnowledgeDocument({ collection, index, path: "guide/intro.md" });
    assert.equal(read.path, join(root, "docs", "guide", "intro.md"));
    assert.equal(read.text, "# Intro\nHello from the handbook.\n");
    assert.equal(read.truncated, false);
    const pdf = await readKnowledgeDocument({ collection, index, path: join(root, "docs", "manual.pdf") });
    assert.equal(pdf.text, "--- Page 1 ---\nFirst page\n\n--- Page 2 ---\nSecond page");
    await assert.rejects(readKnowledgeDocument({ collection, index, path: ".env" }), /may contain secrets/);
    // An indexed file that later became another name of a secret file (a hard link) is refused too.
    await link(join(root, "docs", ".env"), join(root, "docs", "notes.md"));
    await assert.rejects(
      readKnowledgeDocument({ collection, index: { ...index, files: [...index.files, file(join(root, "docs", "notes.md"))] }, path: "notes.md" }),
      /may contain secrets/,
    );
    await assert.rejects(readKnowledgeDocument({ collection, index, path: "missing.md" }), /no indexed document/);
    assert.throws(() => findKnowledgeDocument({ ...index, files: [file("/a/x.md"), file("/b/x.md")] }, "x.md"), /Several documents/);
    await assert.rejects(readKnowledgeDocument({ collection, index: undefined, path: "x" }), /not indexed yet/);

    const deps = {
      visible: async () => ({ collections: [collection] }),
      loadIndex: async () => ({ index }),
    };
    const viaAgent = await readKnowledgeDocumentForAgent(
      { workspace: { workspacePath: "/w/project" }, collection: "handbook", path: "intro.md" },
      deps,
    );
    assert.equal(viaAgent.collectionName, "Handbook");
    await assert.rejects(
      readKnowledgeDocumentForAgent({ workspace: { workspacePath: "/w/project" }, collection: "other", path: "intro.md" }, deps),
      /No knowledge collection "other" is visible from this project\. Available: Handbook\./,
    );
    await assert.rejects(
      readKnowledgeDocumentForAgent(
        { workspace: { workspacePath: "/w/project", workspaceIdentity: "remote:ssh:host:/w/project" }, collection: "handbook", path: "intro.md" },
        deps,
      ),
      /remote|local/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
