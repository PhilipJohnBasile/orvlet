/** The programming update ( setText, setEditorStateJson The General Sign */
export const PROGRAMMATIC_UPDATE_TAG = "orvlet-programmatic";

/**
 * History navigation fills up special labels.
 * before PromptHistoryPlugin Use General when filling history articles PROGRAMMATIC_UPDATE_TAG,
 * SlashCommandPlugin of update listener cannot be distinguished"Users are entering slash The query"and
 * "History of navigation / The old article is written back to the editor", The panel is reopened and COMMAND_PRIORITY_CRITICAL
 * Registration key processor, will be followed ArrowUp/ArrowDown The whole is overwhelmed, and the history index cannot continue to be read.
 * After using the independent label, SlashCommandPlugin Can accurately overcome the history of the update, not affect the user’s loss / Normal panel behavior.
 */
export const HISTORY_NAVIGATION_UPDATE_TAG = "orvlet-history-navigation";
