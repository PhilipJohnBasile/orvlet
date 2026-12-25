// Work chat styles (specs/bot-rooms.md, slice 1e): the owner picks the chat era the Work
// chat surface dresses in. Pure registry + stored-choice parsing; the skins themselves are
// original CSS in workChatThemes.css keyed by the same ids (no logos, no copied assets).
export const WORK_CHAT_THEME_STORAGE_KEY = "orvlet.workChat.theme.v1";

export const WORK_CHAT_THEME_IDS = [
  "modern",
  "slack",
  "discord",
  "teams",
  "skype",
  "msn",
  "aim",
  "aol",
  "terminal",
] as const;
export type WorkChatThemeId = (typeof WORK_CHAT_THEME_IDS)[number];

export interface WorkChatTheme {
  id: WorkChatThemeId;
  label: string;
  /** One plain sentence for the picker. */
  description: string;
}

export const WORK_CHAT_THEMES: readonly WorkChatTheme[] = [
  { id: "modern", label: "Modern", description: "Orvlet's own look, following the app theme." },
  { id: "slack", label: "Slack", description: "Aubergine channel rail, clean white log." },
  { id: "discord", label: "Discord", description: "Dark panels, blurple accents, round avatars." },
  { id: "teams", label: "Teams", description: "Light cards and a purple accent." },
  { id: "skype", label: "Skype", description: "Sky-blue bubbles, your messages on the right." },
  { id: "msn", label: "MSN Messenger", description: "Pale blue window, Tahoma type, friendly bubbles." },
  { id: "aim", label: "AIM", description: "Classic instant-message log with a buddy roster." },
  { id: "aol", label: "AOL Chat Rooms", description: "Room-first log with the people list up front." },
  { id: "terminal", label: "Terminal", description: "Green monospace on black, plain log lines." },
];

/** The 2001-aligned default follows the app theme; Slack and the other era skins stay selectable. */
export const DEFAULT_WORK_CHAT_THEME: WorkChatThemeId = "modern";

/** The stored choice, strictly: anything unknown reads as the default style. */
export function parseWorkChatTheme(raw: string | null): WorkChatThemeId {
  return (WORK_CHAT_THEME_IDS as readonly string[]).includes(raw ?? "")
    ? (raw as WorkChatThemeId)
    : DEFAULT_WORK_CHAT_THEME;
}

export function workChatTheme(id: WorkChatThemeId): WorkChatTheme {
  return WORK_CHAT_THEMES.find((theme) => theme.id === id) ?? WORK_CHAT_THEMES[0]!;
}
