/** English strings of display-only secret masking (specs/secret-display-masking.md). */
const secretDisplayMessages: Record<string, string> = {
  "secretDisplay.hidden.one": "1 secret hidden",
  "secretDisplay.hidden.other": "{count} secrets hidden",
  "secretDisplay.shown": "Secrets shown",
  "secretDisplay.show": "Show",
  "secretDisplay.hide": "Hide",
  "secretDisplay.confirm.title": "Show hidden secrets?",
  "secretDisplay.confirm.description":
    "The secrets masked here will be shown in clear. Anyone who can see your screen can read them.",
  "secretDisplay.confirm.show": "Show secrets",
};

export default secretDisplayMessages;
