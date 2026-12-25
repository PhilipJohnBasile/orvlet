// A2UI version detection and translation (specs/a2ui-surfaces.md, "Versions"): each source message is
// detected as v0.8, v0.9 or v1.0 and turned into entries for the reducer. Pure.
import { A2UI_MAX_MESSAGES, A2UI_V1_VERSION, A2UI_VERSION, type A2uiEntry, type A2uiNote } from "./types.js";
import { translateV08 } from "./v08.js";
import { translateV1 } from "./v1.js";
import { a2uiText, isA2uiRecord, type A2uiJson } from "./values.js";

const V08_KEYS = ["surfaceUpdate", "dataModelUpdate", "beginRendering", "deleteSurface"];

export function translateA2uiMessages(messages: readonly unknown[], initialNotes: readonly A2uiNote[]): { entries: A2uiEntry[]; notes: A2uiNote[] } {
  const notes: A2uiNote[] = [...initialNotes];
  const entries: A2uiEntry[] = [];
  for (const [index, message] of messages.slice(0, A2UI_MAX_MESSAGES).entries()) {
    if (!isA2uiRecord(message)) {
      notes.push({ index, message: "A message must be a JSON object." });
      continue;
    }
    const version = message.version;
    if (version === A2UI_VERSION) entries.push({ index, dialect: "v0.9", message });
    else if (version === A2UI_V1_VERSION || version === "v1.0") entries.push(...translateV1(message, index, notes));
    else if (version === undefined) {
      if (V08_KEYS.some((key) => Object.hasOwn(message, key))) entries.push(...translateV08(message, index, notes));
      else notes.push({ index, message: "A message without a version must be a v0.8 surfaceUpdate, dataModelUpdate, beginRendering or deleteSurface." });
    } else
      notes.push({ index, message: `Unsupported A2UI version ${JSON.stringify(a2uiText(version as A2uiJson).slice(0, 20))}; Orvlet renders v0.9 and v1.0 messages, and v0.8 messages that have no version field.` });
  }
  return { entries, notes };
}
