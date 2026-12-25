// Who a room message reaches (specs/bot-rooms.md, "Addressing and routing"): the mention grammar
// and the routing decision, pure over the room fold. team-rooms.ts re-exports these.
interface RoutableRoom {
  members: readonly { profileId: string; name: string; alias?: string }[];
  roles?: readonly { name: string; holder?: string }[];
}

const NAME_CHAR = /[A-Za-z0-9._-]/u;

/** Lowercase address (name or alias) → profile id, for every member of the room. */
function roomAddresses(room: RoutableRoom): Map<string, string> {
  const addresses = new Map<string, string>();
  for (const member of room.members) {
    addresses.set(member.name.toLowerCase(), member.profileId);
    if (member.alias) addresses.set(member.alias.toLowerCase(), member.profileId);
  }
  // `@role` reaches the member currently holding it; an unheld role addresses nobody.
  for (const role of room.roles ?? []) if (role.holder) addresses.set(role.name.toLowerCase(), role.holder);
  return addresses;
}

/**
 * The members a message explicitly addresses, as profile ids in first-mention order,
 * de-duplicated. `sender` is `user` or the sending bot's profile id; a sender never
 * addresses itself.
 */
export function parseRoomMentions(
  body: string,
  room: RoutableRoom,
  sender: string,
): string[] {
  const addresses = roomAddresses(room);
  const addressed: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] !== "@") continue;
    // The @ must open a word, so an email-like `a@b` never addresses anybody.
    if (index > 0 && NAME_CHAR.test(body[index - 1]!)) continue;
    let end = index + 1;
    while (end < body.length && NAME_CHAR.test(body[end]!)) end += 1;
    if (end === index + 1) continue;
    // A workspace file path like `@src/app.ts` has `/` immediately after the first segment:
    // skip the whole path so it never accidentally wakes a bot named after a directory.
    if (body[end] === "/") {
      while (end < body.length && (body[end] === "/" || NAME_CHAR.test(body[end]!))) end += 1;
      index = end - 1;
      continue;
    }
    const profileId = addresses.get(body.slice(index + 1, end).toLowerCase());
    index = end - 1;
    if (!profileId || profileId === sender || seen.has(profileId)) continue;
    seen.add(profileId);
    addressed.push(profileId);
  }
  return addressed;
}

/**
 * Who a room message is delivered to. Explicit mentions win. An unaddressed owner message is a
 * follow-up to the last bot addressed in the room (while it is still a member), or to the only
 * bot in a one-bot room. A bot's unaddressed post is transcript only — bots reach each other by
 * mentioning, which keeps every hop explicit and the cascade countable.
 */
export function routeRoomMessage(input: {
  room: RoutableRoom;
  /** `user`, or the sending bot's profile id. */
  sender: string;
  body: string;
  /** The bot most recently addressed in this room, if any (from the transcript). */
  lastAddressedProfileId?: string;
}): string[] {
  const mentions = parseRoomMentions(input.body, input.room, input.sender);
  if (mentions.length > 0) return mentions;
  if (input.sender !== "user") return [];
  const memberIds = new Set(input.room.members.map((member) => member.profileId));
  if (input.lastAddressedProfileId && memberIds.has(input.lastAddressedProfileId)) {
    return [input.lastAddressedProfileId];
  }
  if (input.room.members.length === 1) return [input.room.members[0]!.profileId];
  return [];
}
