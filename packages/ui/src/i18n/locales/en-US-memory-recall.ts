/**
 * English strings of automatic memory recall (specs/memory-auto-recall.md): the Settings → Memory
 * switch and the conversation marker. The marker's "Recalled from memory: …" line is written by the
 * runtime in English.
 */
const memoryRecallMessages: Record<string, string> = {
  "settings.memory.autoRecall": "Recall relevant memories automatically",
  "settings.memory.autoRecallDescription":
    "Before each message, Orvlet searches this project's saved memories by keywords, and by meaning when your knowledge encoder runs on this Mac, and adds up to three that clearly match to the request. The conversation shows which memories were recalled and why. With an Orvlet Engine encoder, a message can start the engine and load the encoder. In remote workspaces, memories are not saved automatically and are recalled by keywords only. Applies to new sessions and to sessions restored after a restart.",
  // Why the recalled memories were chosen (every memory had this reason).
  "chat.memoryRecall.byKeywordsAndMeaning": "by keywords and meaning",
  "chat.memoryRecall.byMeaning": "by meaning",
  "chat.memoryRecall.byKeywords": "by keywords",
};

export default memoryRecallMessages;
