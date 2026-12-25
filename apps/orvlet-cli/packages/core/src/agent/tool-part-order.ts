import { isBlockIndex, type ToolPart } from "@orvlet/contracts";

export function selectToolPartsForHistory(parts: ToolPart[]): ToolPart[] {
  // An early execution failure or interrupted stream recovery may rebuild parts; for a given callID
  // restore only the latest record while keeping original physical order for tie-breaking.
  const latestByCallId = new Map(parts.map((part) => [part.callID, part]));
  const latestParts = parts.filter((part) => latestByCallId.get(part.callID) === part);
  if (latestParts.every((part) => isBlockIndex(part.blockIndex))) {
    return latestParts.sort((left, right) => left.blockIndex! - right.blockIndex!);
  }
  if (latestParts.some((part) => part.declarationIndex === undefined)) {
    // Historical or mixed records without sequence numbers retain their original physical order.
    return latestParts;
  }
  // Read-only tools may finish during streaming; preserve declaration order for provider replay.
  return latestParts.sort((left, right) => left.declarationIndex! - right.declarationIndex!);
}
