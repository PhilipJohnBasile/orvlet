// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Review comments on a JSON file whose node can no longer be placed in the tree (specs/json-unplaced-comments.md).
import type { ReviewComment } from "@orvlet/shared";
import type { JsonNode, JsonTreeResult } from "@/lib/jsoncTree.js";

export interface UnplacedJsonComment {
  comment: ReviewComment;
  /** Why the comment is outdated, in words. */
  reason: string;
}

function collectPointers(node: JsonNode, into: Set<string>): Set<string> {
  into.add(node.pointer);
  for (const child of node.children) collectPointers(child, into);
  return into;
}

/** JSON comments of `path` whose pointer is not in the parsed tree (or whose file no longer parses). Pure. */
export function unplacedJsonComments(comments: readonly ReviewComment[], path: string, tree: JsonTreeResult): UnplacedJsonComment[] {
  const pointers = tree.ok ? collectPointers(tree.root, new Set()) : null;
  const unplaced: UnplacedJsonComment[] = [];
  for (const comment of comments) {
    if (comment.anchor.kind !== "json" || comment.anchor.path !== path) continue;
    const pointer = comment.anchor.pointer;
    if (pointers === null) {
      unplaced.push({ comment, reason: "Outdated: the file is not valid JSON right now, so the node cannot be found." });
    } else if (!pointers.has(pointer)) {
      unplaced.push({ comment, reason: `Outdated: ${pointer || "the root"} is no longer in this file.` });
    }
  }
  return unplaced;
}
