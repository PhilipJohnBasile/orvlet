/** Reconstructs explicit parent trees without choosing between alternative answers. */
export function claudeExportBranches(messages: readonly Record<string, unknown>[]): number[][] {
  const positions = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    if (typeof message.uuid !== "string" || !message.uuid || message.uuid.length > 200)
      throw new Error("A message has no supported unique ID.");
    if (positions.has(message.uuid)) throw new Error("The conversation has duplicate message IDs.");
    positions.set(message.uuid, index);
  }
  const hasTree = messages.some((message) => Object.hasOwn(message, "parent_message_uuid"));
  if (!hasTree) return [messages.map((_, index) => index)];
  if (messages.some((message) => !Object.hasOwn(message, "parent_message_uuid")))
    throw new Error("The conversation mixes flat messages and parent-linked messages.");
  const children = new Set<number>();
  const parents = messages.map((message) => {
    const parent = message.parent_message_uuid;
    if (parent === null || parent === "" || parent === "00000000-0000-0000-0000-000000000000")
      return undefined;
    if (typeof parent !== "string" || !positions.has(parent))
      throw new Error("A message refers to an unavailable parent.");
    const index = positions.get(parent)!;
    children.add(index);
    return index;
  });
  const leaves = messages.map((_, index) => index).filter((index) => !children.has(index));
  if (leaves.length > 128) throw new Error("The conversation has more than 128 branches.");
  const visited = new Set<number>();
  const branches = leaves.map((leaf) => {
    const branch: number[] = [],
      seen = new Set<number>();
    let cursor: number | undefined = leaf;
    while (cursor !== undefined) {
      if (seen.has(cursor)) throw new Error("The conversation contains a parent cycle.");
      branch.push(cursor);
      seen.add(cursor);
      visited.add(cursor);
      cursor = parents[cursor];
    }
    return branch.reverse();
  });
  if (visited.size !== messages.length)
    throw new Error("The conversation contains an unreachable parent cycle.");
  return branches;
}
