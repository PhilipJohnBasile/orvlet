// specs/session-tab-drag-reference.md
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSessionReferenceMarkdown,
  parseSessionTabDragPayload,
  serializeSessionTabDragPayload,
  sessionReferenceDropText,
} from "../src/lib/sessionTabDrag.js";

test("payload round-trips with identity", () => {
  const p = { sessionId: "s-1", title: "Fix bug", workspacePath: "/w", workspaceIdentity: "ssh://h/w" };
  assert.deepEqual(parseSessionTabDragPayload(serializeSessionTabDragPayload(p)), p);
});
test("rejects bad payloads", () => {
  assert.equal(parseSessionTabDragPayload("nope"), null);
  assert.equal(parseSessionTabDragPayload(JSON.stringify({ sessionId: " ", title: "", workspacePath: "" })), null);
});
test("markdown uses task:// reference", () => {
  assert.equal(
    buildSessionReferenceMarkdown({ sessionId: "a b", title: "T [x]", workspacePath: "/w" }),
    "[T  x ](task://a%20b)",
  );
});
test("drop text references a session of the same workspace and refuses another", () => {
  const same = { sessionId: "s-1", title: "Fix bug", workspacePath: "/w", workspaceIdentity: "ssh://h/w" };
  assert.equal(sessionReferenceDropText("", same, "ssh://h/w"), "[Fix bug](task://s-1) ");
  assert.equal(sessionReferenceDropText("see", same, "ssh://h/w"), " [Fix bug](task://s-1) ");
  assert.equal(sessionReferenceDropText("see ", same, "ssh://h/w"), "[Fix bug](task://s-1) ");
  // The same path on another host is another workspace, and a path alone does not match an identity.
  assert.equal(sessionReferenceDropText("", same, "/w"), null);
  assert.equal(sessionReferenceDropText("", { ...same, workspaceIdentity: undefined }, "/w"), "[Fix bug](task://s-1) ");
});
