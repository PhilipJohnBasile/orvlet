// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import type { ReviewComment } from "@orvlet/shared";
import { parseJsonTree } from "../src/lib/jsoncTree.js";
import { unplacedJsonComments } from "../src/lib/jsonUnplacedComments.js";

const comment = (id: string, path: string, pointer: string): ReviewComment =>
  ({ id, body: `note ${id}`, status: "open", anchor: { kind: "json", path, pointer, line: 1, value: "x" } }) as unknown as ReviewComment;

test("comments whose JSON node is gone are unplaced with a reason; others and other files are not", () => {
  const tree = parseJsonTree('{ "name": "demo", "servers": [ { "port": 1 } ] }');
  const comments = [comment("a", "c.json", "/servers/0/port"), comment("b", "c.json", "/tools/lint"), comment("c", "other.json", "/gone")];
  const unplaced = unplacedJsonComments(comments, "c.json", tree);
  assert.deepEqual(unplaced.map((u) => u.comment.id), ["b"]);
  assert.match(unplaced[0]!.reason, /\/tools\/lint is no longer in this file/u);
});

test("an invalid file leaves every comment of it unplaced", () => {
  const unplaced = unplacedJsonComments([comment("a", "c.json", "/x")], "c.json", parseJsonTree('{ "a": 1 "b": 2 }'));
  assert.equal(unplaced.length, 1);
  assert.match(unplaced[0]!.reason, /not valid JSON/u);
});
