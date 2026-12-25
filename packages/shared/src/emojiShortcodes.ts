// Emoji shortcodes (specs/composer-emoji-shortcodes.md, row 1914): `:name:` becomes the emoji and a partial
// `:na` lists matching shortcodes. Pure functions; the composer plugin owns the editor and the setting.

const SHORTCODES: ReadonlyArray<readonly [string, string]> = [
  ["smile", "😄"],
  ["smiley", "😃"],
  ["grin", "😁"],
  ["laughing", "😆"],
  ["joy", "😂"],
  ["rofl", "🤣"],
  ["slightly_smiling_face", "🙂"],
  ["wink", "😉"],
  ["blush", "😊"],
  ["innocent", "😇"],
  ["heart_eyes", "😍"],
  ["star_struck", "🤩"],
  ["kissing_heart", "😘"],
  ["yum", "😋"],
  ["stuck_out_tongue", "😛"],
  ["thinking", "🤔"],
  ["neutral_face", "😐"],
  ["expressionless", "😑"],
  ["unamused", "😒"],
  ["roll_eyes", "🙄"],
  ["grimacing", "😬"],
  ["relieved", "😌"],
  ["pensive", "😔"],
  ["sleepy", "😪"],
  ["sleeping", "😴"],
  ["sunglasses", "😎"],
  ["nerd_face", "🤓"],
  ["confused", "😕"],
  ["worried", "😟"],
  ["slightly_frowning_face", "🙁"],
  ["cry", "😢"],
  ["sob", "😭"],
  ["scream", "😱"],
  ["angry", "😠"],
  ["rage", "😡"],
  ["flushed", "😳"],
  ["sweat_smile", "😅"],
  ["sweat", "😓"],
  ["hushed", "😯"],
  ["open_mouth", "😮"],
  ["astonished", "😲"],
  ["exploding_head", "🤯"],
  ["partying_face", "🥳"],
  ["pleading_face", "🥺"],
  ["hugs", "🤗"],
  ["shushing_face", "🤫"],
  ["zipper_mouth_face", "🤐"],
  ["skull", "💀"],
  ["ghost", "👻"],
  ["alien", "👽"],
  ["robot", "🤖"],
  ["poop", "💩"],
  ["clown_face", "🤡"],
  ["see_no_evil", "🙈"],
  ["hear_no_evil", "🙉"],
  ["speak_no_evil", "🙊"],
  ["heart", "❤️"],
  ["orange_heart", "🧡"],
  ["yellow_heart", "💛"],
  ["green_heart", "💚"],
  ["blue_heart", "💙"],
  ["purple_heart", "💜"],
  ["black_heart", "🖤"],
  ["broken_heart", "💔"],
  ["sparkling_heart", "💖"],
  ["two_hearts", "💕"],
  ["100", "💯"],
  ["boom", "💥"],
  ["collision", "💥"],
  ["sparkles", "✨"],
  ["star", "⭐"],
  ["star2", "🌟"],
  ["zap", "⚡"],
  ["fire", "🔥"],
  ["snowflake", "❄️"],
  ["rainbow", "🌈"],
  ["sunny", "☀️"],
  ["cloud", "☁️"],
  ["umbrella", "☔"],
  ["droplet", "💧"],
  ["ocean", "🌊"],
  ["earth_americas", "🌎"],
  ["moon", "🌙"],
  ["thumbsup", "👍"],
  ["+1", "👍"],
  ["thumbsdown", "👎"],
  ["-1", "👎"],
  ["ok_hand", "👌"],
  ["v", "✌️"],
  ["crossed_fingers", "🤞"],
  ["metal", "🤘"],
  ["wave", "👋"],
  ["raised_hands", "🙌"],
  ["clap", "👏"],
  ["pray", "🙏"],
  ["handshake", "🤝"],
  ["muscle", "💪"],
  ["point_up", "☝️"],
  ["point_down", "👇"],
  ["point_left", "👈"],
  ["point_right", "👉"],
  ["eyes", "👀"],
  ["brain", "🧠"],
  ["tada", "🎉"],
  ["confetti_ball", "🎊"],
  ["balloon", "🎈"],
  ["gift", "🎁"],
  ["trophy", "🏆"],
  ["medal_sports_medal", "🏅"],
  ["dart", "🎯"],
  ["rocket", "🚀"],
  ["airplane", "✈️"],
  ["car", "🚗"],
  ["bike", "🚲"],
  ["ship", "🚢"],
  ["house", "🏠"],
  ["office", "🏢"],
  ["bulb", "💡"],
  ["bell", "🔔"],
  ["bookmark", "🔖"],
  ["book", "📖"],
  ["books", "📚"],
  ["memo", "📝"],
  ["pencil2", "✏️"],
  ["pushpin", "📌"],
  ["paperclip", "📎"],
  ["link", "🔗"],
  ["lock", "🔒"],
  ["unlock", "🔓"],
  ["key", "🔑"],
  ["hammer", "🔨"],
  ["wrench", "🔧"],
  ["gear", "⚙️"],
  ["nut_and_bolt", "🔩"],
  ["shield", "🛡️"],
  ["mag", "🔍"],
  ["microscope", "🔬"],
  ["telescope", "🔭"],
  ["computer", "💻"],
  ["keyboard", "⌨️"],
  ["desktop_computer", "🖥️"],
  ["iphone", "📱"],
  ["email", "📧"],
  ["envelope", "✉️"],
  ["package", "📦"],
  ["inbox_tray", "📥"],
  ["outbox_tray", "📤"],
  ["calendar", "📅"],
  ["clock", "🕐"],
  ["hourglass", "⌛"],
  ["alarm_clock", "⏰"],
  ["chart_with_upwards_trend", "📈"],
  ["chart_with_downwards_trend", "📉"],
  ["bar_chart", "📊"],
  ["clipboard", "📋"],
  ["file_folder", "📁"],
  ["open_file_folder", "📂"],
  ["wastebasket", "🗑️"],
  ["battery", "🔋"],
  ["electric_plug", "🔌"],
  ["moneybag", "💰"],
  ["dollar", "💵"],
  ["credit_card", "💳"],
  ["gem", "💎"],
  ["coffee", "☕"],
  ["tea", "🍵"],
  ["pizza", "🍕"],
  ["hamburger", "🍔"],
  ["fries", "🍟"],
  ["cake", "🍰"],
  ["cookie", "🍪"],
  ["beer", "🍺"],
  ["wine_glass", "🍷"],
  ["apple", "🍎"],
  ["banana", "🍌"],
  ["avocado", "🥑"],
  ["cat", "🐱"],
  ["dog", "🐶"],
  ["mouse", "🐭"],
  ["rabbit", "🐰"],
  ["fox_face", "🦊"],
  ["bear", "🐻"],
  ["panda_face", "🐼"],
  ["unicorn", "🦄"],
  ["bee", "🐝"],
  ["bug", "🐛"],
  ["butterfly", "🦋"],
  ["snake", "🐍"],
  ["turtle", "🐢"],
  ["octopus", "🐙"],
  ["whale", "🐳"],
  ["dolphin", "🐬"],
  ["penguin", "🐧"],
  ["chicken", "🐔"],
  ["owl", "🦉"],
  ["eagle", "🦅"],
  ["tree", "🌳"],
  ["seedling", "🌱"],
  ["cactus", "🌵"],
  ["four_leaf_clover", "🍀"],
  ["rose", "🌹"],
  ["sunflower", "🌻"],
  ["tulip", "🌷"],
  ["mushroom", "🍄"],
  ["white_check_mark", "✅"],
  ["heavy_check_mark", "✔️"],
  ["x", "❌"],
  ["warning", "⚠️"],
  ["no_entry", "⛔"],
  ["stop_sign", "🛑"],
  ["question", "❓"],
  ["exclamation", "❗"],
  ["bangbang", "‼️"],
  ["information_source", "ℹ️"],
  ["recycle", "♻️"],
  ["arrow_up", "⬆️"],
  ["arrow_down", "⬇️"],
  ["arrow_left", "⬅️"],
  ["arrow_right", "➡️"],
  ["arrows_counterclockwise", "🔄"],
  ["new", "🆕"],
  ["ok", "🆗"],
  ["sos", "🆘"],
  ["construction", "🚧"],
  ["rotating_light", "🚨"],
  ["checkered_flag", "🏁"],
  ["triangular_flag_on_post", "🚩"],
  ["red_circle", "🔴"],
  ["large_orange_circle", "🟠"],
  ["large_yellow_circle", "🟡"],
  ["large_green_circle", "🟢"],
  ["large_blue_circle", "🔵"],
  ["purple_circle", "🟣"],
  ["white_circle", "⚪"],
  ["black_circle", "⚫"],
  ["shrug", "🤷"],
  ["facepalm", "🤦"],
  ["raised_hand", "✋"],
  ["writing_hand", "✍️"],
  ["musical_note", "🎵"],
  ["notes", "🎶"],
  ["microphone", "🎤"],
  ["headphones", "🎧"],
  ["video_game", "🎮"],
  ["art", "🎨"],
  ["movie_camera", "🎥"],
  ["camera", "📷"],
  ["crown", "👑"],
  ["ring", "💍"],
  ["lipstick", "💄"],
  ["sparkle", "❇️"],
  ["infinity", "♾️"],
  ["copyright", "©️"],
  ["registered", "®️"],
  ["tm", "™️"],
];

const BY_NAME = new Map<string, string>(SHORTCODES);

/** Names are letters, digits, `_`, `+` and `-`. */
const NAME_CHARS = /^[a-z0-9_+-]+$/u;
/** A shortcode starts at the beginning of the text or after whitespace or an opening bracket, so URLs (`http://`) and times (`10:30:`) stay untouched. */
const START_BOUNDARY = /[\s([{"'`]/u;

export const EMOJI_SUGGESTION_LIMIT = 8;
export const EMOJI_SUGGESTION_MIN_QUERY = 2;

export function emojiForShortcode(name: string): string | undefined {
  return BY_NAME.get(name.toLowerCase());
}

export interface EmojiShortcodeMatch {
  /** Offset in the text where `:name:` begins. */
  start: number;
  /** Length of `:name:`. */
  length: number;
  emoji: string;
}

/** The completed `:name:` that ends exactly at the end of `textBeforeCursor`, when `name` is a known shortcode. */
export function completedEmojiShortcode(textBeforeCursor: string): EmojiShortcodeMatch | null {
  if (!textBeforeCursor.endsWith(":") || textBeforeCursor.length < 3) return null;
  const open = textBeforeCursor.lastIndexOf(":", textBeforeCursor.length - 2);
  if (open < 0) return null;
  const name = textBeforeCursor.slice(open + 1, -1).toLowerCase();
  if (!NAME_CHARS.test(name)) return null;
  const before = open > 0 ? textBeforeCursor[open - 1]! : "";
  if (before && !START_BOUNDARY.test(before)) return null;
  const emoji = BY_NAME.get(name);
  return emoji ? { start: open, length: name.length + 2, emoji } : null;
}

export interface EmojiShortcodeQuery {
  start: number;
  query: string;
}

/** The partial `:query` being typed at the end of `textBeforeCursor` (at least two name characters), or null. */
export function partialEmojiShortcode(textBeforeCursor: string): EmojiShortcodeQuery | null {
  const match = /(?:^|[\s([{"'`]):([a-z0-9_+-]{2,})$/iu.exec(textBeforeCursor);
  if (!match) return null;
  const query = match[1]!.toLowerCase();
  return { start: textBeforeCursor.length - query.length - 1, query };
}

export interface EmojiSuggestion {
  name: string;
  emoji: string;
}

/** Shortcodes that start with the query first (an exact name leads), then ones that contain it; at most `limit`. */
export function suggestEmojiShortcodes(query: string, limit = EMOJI_SUGGESTION_LIMIT): EmojiSuggestion[] {
  const needle = query.trim().toLowerCase();
  if (needle.length < EMOJI_SUGGESTION_MIN_QUERY) return [];
  const starts: EmojiSuggestion[] = [];
  const contains: EmojiSuggestion[] = [];
  for (const [name, emoji] of SHORTCODES) {
    if (name.startsWith(needle)) starts.push({ name, emoji });
    else if (name.includes(needle)) contains.push({ name, emoji });
  }
  // An exact name leads, then the other prefix matches by shorter name, then names that contain the query.
  starts.sort((a, b) => Number(b.name === needle) - Number(a.name === needle) || a.name.length - b.name.length);
  return [...starts, ...contains].slice(0, limit);
}
