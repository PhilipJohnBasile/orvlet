// Custom footer-pet sprite files (specs/tui-v508-terminal-additions.md, "Ambient pet in the footer"):
// validation of the untrusted JSON a user points `/pets custom` at. Pure: the CLI reads the file and
// passes the text here; the TUI only ever receives the validated frames.
import { TUI_PET_STATES, type TuiPetFrame, type TuiPetSprite, type TuiPetState } from "./preferences.js";

export const TUI_PET_SPRITE_MAX_BYTES = 8 * 1024;
export const TUI_PET_MAX_FRAMES = 8;
export const TUI_PET_MAX_LINES = 2;
export const TUI_PET_MAX_COLUMNS = 16;

const ANSI_16 = [
  "#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
] as const;
const ANSI_BRIGHT = [
  "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
] as const;

function hex(value: number): string {
  return value.toString(16).padStart(2, "0");
}

/** xterm 256-colour palette entry as #rrggbb. */
function ansi256(index: number): string {
  if (index < 8) return ANSI_16[index]!;
  if (index < 16) return ANSI_BRIGHT[index - 8]!;
  if (index < 232) {
    const cube = index - 16;
    const level = (n: number) => (n === 0 ? 0 : 55 + n * 40);
    return `#${hex(level(Math.floor(cube / 36)))}${hex(level(Math.floor(cube / 6) % 6))}${hex(level(cube % 6))}`;
  }
  const grey = 8 + (index - 232) * 10;
  return `#${hex(grey)}${hex(grey)}${hex(grey)}`;
}

/** Applies one SGR parameter list to the current colour; undefined result = invalid sequence. */
function applySgr(params: number[], current: string | undefined): { color: string | undefined } | undefined {
  if (params.length === 0) return { color: undefined };
  let color = current;
  for (let index = 0; index < params.length; index += 1) {
    const code = params[index]!;
    if (code === 0 || code === 39) color = undefined;
    else if (code >= 30 && code <= 37) color = ANSI_16[code - 30];
    else if (code >= 90 && code <= 97) color = ANSI_BRIGHT[code - 90];
    else if (code === 38 && params[index + 1] === 5) {
      const value = params[index + 2];
      if (value === undefined || value > 255) return undefined;
      color = ansi256(value);
      index += 2;
    } else if (code === 38 && params[index + 1] === 2) {
      const [r, g, b] = params.slice(index + 2, index + 5);
      if ([r, g, b].some((part) => part === undefined || part > 255)) return undefined;
      color = `#${hex(r!)}${hex(g!)}${hex(b!)}`;
      index += 4;
    } else return undefined;
  }
  return { color };
}

/** Parses one frame string into coloured segments per line, or a problem. */
export function parseTuiPetFrame(frame: string): TuiPetFrame | { problem: string } {
  const lines = frame.split("\n");
  if (lines.length > TUI_PET_MAX_LINES) return { problem: `a frame has more than ${TUI_PET_MAX_LINES} lines` };
  let color: string | undefined;
  const parsed: Array<Array<{ text: string; color?: string }>> = [];
  for (const line of lines) {
    const segments: Array<{ text: string; color?: string }> = [];
    let text = "";
    let columns = 0;
    const flush = () => {
      if (text) segments.push(color ? { text, color } : { text });
      text = "";
    };
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index]!;
      if (char === "\u001b") {
        // eslint-disable-next-line no-control-regex -- an SGR sequence starts with ESC
        const match = /^\u001b\[([0-9;]*)m/u.exec(line.slice(index));
        if (!match) return { problem: "only ANSI colour (SGR) escape sequences are allowed" };
        const params = match[1] ? match[1].split(";").map((part) => Number(part === "" ? "0" : part)) : [];
        if (params.some((part) => !Number.isInteger(part))) return { problem: "a colour sequence is invalid" };
        const next = applySgr(params, color);
        if (!next) return { problem: "only foreground colour sequences are allowed" };
        flush();
        color = next.color;
        index += match[0].length - 1;
        continue;
      }
      const code = char.charCodeAt(0);
      if (code < 0x20 || code > 0x7e) return { problem: "frames may contain printable ASCII only" };
      text += char;
      columns += 1;
      if (columns > TUI_PET_MAX_COLUMNS) {
        return { problem: `a frame line is wider than ${TUI_PET_MAX_COLUMNS} columns` };
      }
    }
    flush();
    parsed.push(segments);
  }
  return parsed;
}

/** Validates a sprite file's text. */
export function parseTuiPetSprite(text: string): TuiPetSprite | { problem: string } {
  if (new TextEncoder().encode(text).length > TUI_PET_SPRITE_MAX_BYTES) {
    return { problem: `the file is larger than ${TUI_PET_SPRITE_MAX_BYTES / 1024} KiB` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { problem: "the file is not valid JSON" };
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return { problem: "the file must hold a JSON object" };
  const record = json as Record<string, unknown>;
  if (record.version !== 1) return { problem: "version must be 1" };
  const name = typeof record.name === "string" ? record.name.trim().slice(0, 40) : "";
  // eslint-disable-next-line no-control-regex -- control characters are what is refused
  if (!name || /[\u0000-\u001f\u007f]/u.test(name)) return { problem: "name must be a short printable text" };
  const frames = record.frames;
  if (!frames || typeof frames !== "object" || Array.isArray(frames)) return { problem: "frames must be an object" };
  const result: Partial<Record<TuiPetState, TuiPetFrame[]>> = {};
  for (const [state, value] of Object.entries(frames as Record<string, unknown>)) {
    if (!(TUI_PET_STATES as readonly string[]).includes(state)) return { problem: `unknown state “${state}”` };
    if (!Array.isArray(value) || value.length === 0 || value.length > TUI_PET_MAX_FRAMES) {
      return { problem: `${state} must list 1 to ${TUI_PET_MAX_FRAMES} frames` };
    }
    const parsedFrames: TuiPetFrame[] = [];
    for (const frame of value) {
      if (typeof frame !== "string") return { problem: `${state} frames must be strings` };
      const parsed = parseTuiPetFrame(frame);
      if ("problem" in parsed) return { problem: `${state}: ${parsed.problem}` };
      parsedFrames.push(parsed);
    }
    result[state as TuiPetState] = parsedFrames;
  }
  if (!result.idle) return { problem: "frames.idle is required" };
  return { name, frames: { ...result, idle: result.idle } };
}
