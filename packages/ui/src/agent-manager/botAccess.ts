// What a bot may use, shown read-only in the room roster (specs/bot-rooms.md, "Per-bot access").
// Tools, permission mode and model are owned by the bot's profile (specs/agent-profiles.md); the
// room grants and changes nothing, it only shows them.
import type { AgentProfileMenuItem } from "@/v4/composer/agentProfileMenuItems.js";

export function botAccessLines(profile: AgentProfileMenuItem | undefined, otherRooms: readonly string[]): string[] {
  const lines: string[] = [];
  if (!profile) {
    lines.push("Profile not found");
  } else {
    const tools = profile.tools?.filter((tool) => tool.trim().length > 0) ?? [];
    lines.push(tools.length === 0 || tools.includes("*") ? "All tools" : `Tools: ${tools.join(", ")}`);
    if (profile.disallowedTools?.length) lines.push(`Hidden: ${profile.disallowedTools.join(", ")}`);
    lines.push(`Permissions: ${profile.defaultPermissionMode ?? "ask"}`);
    if (profile.modelSelection) lines.push(`Model: ${profile.modelSelection.modelId}`);
  }
  lines.push(otherRooms.length === 0 ? "Only in this room" : `Also in: ${otherRooms.map((title) => `#${title}`).join(", ")}`);
  return lines;
}

/** Per bot (profile id), the titles of the other non-archived rooms of the snapshot it is a member of. */
export function otherRoomsByProfile(
  rooms: ReadonlyArray<{ id: string; title: string; archived: boolean; members: ReadonlyArray<{ profileId: string }> }>,
  currentRoomId: string,
): Map<string, string[]> {
  const byProfile = new Map<string, string[]>();
  for (const room of rooms) {
    if (room.archived || room.id === currentRoomId) continue;
    for (const member of room.members) byProfile.set(member.profileId, [...(byProfile.get(member.profileId) ?? []), room.title]);
  }
  return byProfile;
}
