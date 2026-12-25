// `/raw`, `/leader`, `/pets` and `/screen-reader` (specs/tui-v508-terminal-additions.md): change one
// TUI preference, save it in `~/.orvlet/cli/tui.json` and return the change so the TUI applies it.
import type { TuiSubmitPromptResult } from "@orvlet/tui";
import {
  DEFAULT_TUI_LEADER,
  formatTuiKeySpec,
  isTuiLeaderSecondKey,
  parseTuiKeySpec,
  parseTuiLeaderTarget,
  resolveTuiKeymap,
  TUI_LEADER_ACTIONS,
  tuiLeaderConflictMessage,
  tuiLeaderKeyConflict,
  type TuiLeaderPreference,
  type TuiPetName,
  type TuiPreferencesInput,
} from "@orvlet/contracts";
import { isAbsolute } from "node:path";
import { readTuiPreferences, updateTuiPreferences } from "../../tui-preferences/file.js";
import { readTuiPetSpriteFile } from "../../tui-preferences/pet-sprite-file.js";
import type { CommandCenterDeps } from "../types.js";
import { splitArgs } from "../utils.js";

export type TuiV508PreferenceCommandName = "raw" | "leader" | "pets" | "screen-reader";

async function current(path: string): Promise<TuiPreferencesInput> {
  const read = await readTuiPreferences(path);
  return read.status === "ok" ? read.preferences : {};
}

async function save(
  path: string,
  changes: TuiPreferencesInput,
  response: string,
  deps: CommandCenterDeps,
  applied: TuiPreferencesInput = changes,
): Promise<TuiSubmitPromptResult> {
  try {
    await updateTuiPreferences(path, changes);
  } catch (error) {
    return { mode: deps.getMode?.(), response: error instanceof Error ? error.message : String(error) };
  }
  return { mode: deps.getMode?.(), response, tuiPreferences: applied };
}

function reply(deps: CommandCenterDeps, response: string): TuiSubmitPromptResult {
  return { mode: deps.getMode?.(), response };
}

async function raw(args: string[], path: string, deps: CommandCenterDeps): Promise<TuiSubmitPromptResult> {
  const value = args[0]?.toLowerCase();
  if (args.length > 1 || (value !== undefined && value !== "on" && value !== "off")) {
    return reply(deps, "Usage: /raw [on|off]");
  }
  const enabled = value === undefined ? !((await current(path)).rawScrollback === true) : value === "on";
  return save(
    path,
    { rawScrollback: enabled },
    enabled
      ? "Raw scrollback on: the transcript is plain text and the terminal's own selection copies it."
      : "Raw scrollback off.",
    deps,
  );
}

function describeLeader(leader: TuiLeaderPreference): string {
  if (leader.key === null) return "The leader key is off. Use /leader key <key> to turn it on.";
  const bindings = Object.entries(leader.bindings)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, target]) => `${key} ${target}`)
    .join(", ");
  return `Leader key ${leader.key}: ${bindings || "(no bindings)"}. Use /leader key <key>, /leader bind <char> <action|/command>, /leader unbind <char>, /leader off or /leader default.`;
}

async function leader(args: string[], path: string, deps: CommandCenterDeps): Promise<TuiSubmitPromptResult> {
  const settings = await current(path);
  const active = settings.leader ?? DEFAULT_TUI_LEADER;
  const [verb, ...rest] = args;
  const usage = "Usage: /leader [off|default|key <key>|bind <char> <action|/command>|unbind <char>]";
  switch (verb?.toLowerCase()) {
    case undefined:
      return reply(deps, describeLeader(active));
    case "off":
      return save(path, { leader: { ...active, key: null } }, "Leader key off.", deps);
    case "default":
      return save(path, { leader: DEFAULT_TUI_LEADER }, `Leader key reset. ${describeLeader(DEFAULT_TUI_LEADER)}`, deps);
    case "key": {
      const spec = rest.length === 1 ? parseTuiKeySpec(rest[0]!) : undefined;
      if (!spec) return reply(deps, `${usage}. Keys use the keymap syntax, for example ctrl+x.`);
      const keyText = formatTuiKeySpec(spec);
      // A conflict is reported and nothing is saved (specs/tui-v508-terminal-additions.md).
      const owner = tuiLeaderKeyConflict(spec, resolveTuiKeymap(settings.keymap).keymap);
      if (owner) return reply(deps, `${tuiLeaderConflictMessage(keyText, owner).replace("; leader off.", ".")} Nothing was saved.`);
      return save(path, { leader: { ...active, key: keyText } }, `Leader key ${keyText}.`, deps);
    }
    case "bind": {
      const [key, ...targetParts] = rest;
      const target = targetParts.join(" ");
      if (!key || !target || !isTuiLeaderSecondKey(key)) {
        return reply(deps, `${usage}. The second key is one lowercase letter or digit.`);
      }
      const parsed = parseTuiLeaderTarget(target);
      if ("problem" in parsed) {
        return reply(deps, `${parsed.problem}. Actions: ${TUI_LEADER_ACTIONS.join(", ")}.`);
      }
      return save(
        path,
        { leader: { ...active, bindings: { ...active.bindings, [key]: target } } },
        `Leader ${key} runs ${target}.`,
        deps,
      );
    }
    case "unbind": {
      const key = rest[0];
      if (!key || rest.length > 1 || !(key in active.bindings)) return reply(deps, `No leader binding on ${key ?? "that key"}.`);
      const bindings = { ...active.bindings };
      delete bindings[key];
      return save(path, { leader: { ...active, bindings } }, `Leader ${key} unbound.`, deps);
    }
    default:
      return reply(deps, usage);
  }
}

const PET_DESCRIPTIONS: Readonly<Record<Exclude<TuiPetName, "custom">, string>> = {
  off: "No pet",
  pip: "Pip, a small robot",
  moth: "Moth",
};

async function pets(rawArgs: string, path: string, deps: CommandCenterDeps): Promise<TuiSubmitPromptResult> {
  const args = splitArgs(rawArgs);
  const settings = await current(path);
  const active = settings.pet?.name ?? "off";
  if (args.length === 0) {
    const names: TuiPetName[] = ["off", "pip", "moth", ...(settings.pet?.spritePath ? (["custom"] as const) : [])];
    return {
      mode: deps.getMode?.(),
      response: "Choose a footer pet.",
      selection: {
        emptyMessage: "No pets are available.",
        help: "Type to filter, Up/Down choose, Enter applies, Esc cancels",
        title: "Footer Pet",
        prompt: "Choose a footer pet.",
        items: names.map((name) => ({
          id: name,
          primary: name === "custom" ? `Custom (${settings.pet?.spritePath ?? ""})` : PET_DESCRIPTIONS[name],
          command: `/pets ${name}`,
          ...(name === active ? { meta: "current" } : {}),
        })),
      },
    };
  }
  const name = args[0]!.toLowerCase();
  if (name === "custom") {
    const spritePath = rawArgs.trim().replace(/^custom\b\s*/iu, "").trim() || settings.pet?.spritePath;
    if (!spritePath || !isAbsolute(spritePath)) return reply(deps, "Usage: /pets custom <absolute path to a sprite JSON file>");
    const sprite = await readTuiPetSpriteFile(spritePath);
    if ("problem" in sprite) return reply(deps, `Pet sprite ${spritePath}: ${sprite.problem}. Nothing was saved.`);
    return save(
      path,
      { pet: { name: "custom", spritePath } },
      `Footer pet: ${sprite.name}.`,
      deps,
      { pet: { name: "custom", spritePath, sprite } },
    );
  }
  if (args.length > 1 || !(name in PET_DESCRIPTIONS)) return reply(deps, "Usage: /pets [off|pip|moth|custom <path>]");
  const pet = { name: name as Exclude<TuiPetName, "custom">, ...(settings.pet?.spritePath ? { spritePath: settings.pet.spritePath } : {}) };
  return save(path, { pet }, name === "off" ? "Footer pet off." : `Footer pet: ${PET_DESCRIPTIONS[pet.name]}.`, deps);
}

async function screenReader(args: string[], path: string, deps: CommandCenterDeps): Promise<TuiSubmitPromptResult> {
  const value = args[0]?.toLowerCase();
  if (args.length === 0) {
    const enabled = (await current(path)).screenReader === true;
    return reply(deps, `Screen-reader mode is ${enabled ? "on" : "off"} for the next start. Use /screen-reader on or /screen-reader off, or start with --screen-reader.`);
  }
  if (args.length > 1 || (value !== "on" && value !== "off")) return reply(deps, "Usage: /screen-reader [on|off]");
  return save(
    path,
    { screenReader: value === "on" },
    value === "on"
      ? "Screen-reader mode starts the next time you open Orvlet: plain lines, no boxes or animation."
      : "Screen-reader mode is off from the next start.",
    deps,
  );
}

export async function handleTuiV508PreferenceCommand(
  name: TuiV508PreferenceCommandName,
  rawArgs: string,
  deps: CommandCenterDeps,
  path: string,
): Promise<TuiSubmitPromptResult> {
  const args = splitArgs(rawArgs);
  switch (name) {
    case "raw":
      return raw(args, path, deps);
    case "leader":
      return leader(args, path, deps);
    case "pets":
      return pets(rawArgs, path, deps);
    case "screen-reader":
      return screenReader(args, path, deps);
  }
}
