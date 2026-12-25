/**
 * The exact Godot CLI surface the playtest loop drives (specs/game-engine-playtest-loop.md,
 * "Godot headless lane"). Pure: argument construction, the instrumentation runner source and output
 * parsing only. Process and file ownership lives outside this pure module (the row 1529 node-side
 * driver in packages/shared/test/godot-playtest-node.ts drives it today).
 */
import type { PlaytestBudget } from "./game-engine-playtest.js";

/** `godot --version` prints one line such as `4.2.stable.official.<hash>`. */
export function parseGodotVersionOutput(stdout: string): string | undefined {
  const firstLine = stdout.split("\n", 1)[0]?.trim() ?? "";
  const match = /^([0-9]+\.[0-9]+(?:\.[0-9]+)?)(?:\.|$)/u.exec(firstLine);
  return match?.[1];
}

export function godotVersionArgs(): readonly string[] {
  return ["--version"];
}

/** Root-relative project path as a Godot resource path. */
export function toGodotResourcePath(rootRelativePath: string): string {
  return `res://${rootRelativePath}`;
}

/** Inverse of `toGodotResourcePath`; undefined for non-project resources (`uid://`, absolute). */
export function fromGodotResourcePath(resourcePath: string): string | undefined {
  return resourcePath.startsWith("res://") ? resourcePath.slice("res://".length) : undefined;
}

export function godotCheckOnlyArgs(
  projectRoot: string,
  rootRelativeScriptPath: string,
): readonly string[] {
  return [
    "--headless",
    "--path",
    projectRoot,
    "--check-only",
    "--script",
    toGodotResourcePath(rootRelativeScriptPath),
  ];
}

/** Minimum modern Godot 4 series supported natively by Orvlet (Dec 2026 release: arm64 + Metal + .NET 10). */
export const GODOT_MIN_MODERN_SERIES = "4.8";
/** Default Godot editor Language Server Protocol (GDScript LSP) TCP port on loopback. */
export const GODOT_EDITOR_LSP_PORT = 6005;
/** Default Godot editor Debug Adapter Protocol (DAP) TCP port on loopback. */
export const GODOT_EDITOR_DAP_PORT = 6006;

/**
 * Engine series (`major.minor`) of a probed binary version: `4.8.1` -> `4.8`. A Godot 4 project's
 * `config/features` list records the series it was made with, so the binary must match it.
 */
export function godotEngineSeries(version: string): string | undefined {
  return /^([0-9]+\.[0-9]+)(?:\.[0-9]+)?$/u.exec(version)?.[1];
}

/** Explicit Apple Metal rendering driver flags for windowed/editor Godot 4.8+ runs on Apple Silicon. */
export function godotMetalDriverArgs(): readonly string[] {
  return ["--rendering-driver", "metal"];
}

/** Headless asset import pass (generates `.godot/` imported resources cleanly before export/CI). */
export function godotImportHeadlessArgs(projectRoot: string): readonly string[] {
  return ["--headless", "--path", projectRoot, "--import", "--quit"];
}

/** Headless release export pass (supports Godot 4.8+ single-architecture macOS arm64 export presets). */
export function godotExportReleaseArgs(
  projectRoot: string,
  presetName: string,
  outputPath: string,
): readonly string[] {
  return ["--headless", "--path", projectRoot, "--export-release", presetName, outputPath];
}

/** Extra main-loop iterations allowed after the runner's frame budget before Godot quits itself. */
export const GODOT_QUIT_AFTER_GRACE_FRAMES = 120;
/** Fixed physics/frame rate for playtests: deterministic steps, no real-time pacing. */
export const GODOT_PLAYTEST_FIXED_FPS = 60;
export const GODOT_PLAYTEST_RUNNER_FILE = "orvlet_playtest_runner.gd";

/**
 * The bounded headless playtest invocation. The runner script is loaded with `--script` from
 * outside the project, so nothing is added to the user's project. `--fixed-fps` makes every
 * iteration one deterministic frame and `--quit-after` (iterations) is a hard stop past the
 * runner's own budget. The identical argument list is the "same check" for the first run and the
 * post-repair repeat run; only the run ID (outside the process) differs.
 */
export function godotPlaytestArgs(
  projectRoot: string,
  budget: PlaytestBudget,
  runnerScriptPath: string,
): readonly string[] {
  return [
    "--headless",
    "--path",
    projectRoot,
    "--fixed-fps",
    String(GODOT_PLAYTEST_FIXED_FPS),
    "--quit-after",
    String(budget.frames + GODOT_QUIT_AFTER_GRACE_FRAMES),
    "--script",
    runnerScriptPath,
    "--",
    `--seed=${budget.seed}`,
    `--events=${budget.inputEvents}`,
    `--frames=${budget.frames}`,
  ];
}

/**
 * The instrumentation runner (GDScript, Godot 4). It instantiates the project's main scene, drives
 * a seeded sequence of `ui_left`/`ui_right` presses (one line per input event), measures how far
 * every CharacterBody2D/3D travels, and prints the output contract: a defect line when a body
 * never moves under directional input, otherwise the clean-run line. It writes nothing.
 */
export const GODOT_PLAYTEST_RUNNER_SOURCE = `extends SceneTree
# Orvlet bounded playtest runner (specs/game-engine-playtest-loop.md, "Godot headless lane").
# Loaded with --script from outside the project; it never writes into the project.

var _frames := 60
var _events := 10
var _seed := 0
var _frame := 0
var _bodies: Array = []
var _last: Dictionary = {}
var _travel: Dictionary = {}
var _schedule: Array = []
var _held := ""
var _done := false

func _initialize() -> void:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--seed="):
			_seed = int(arg.substr(7))
		elif arg.begins_with("--events="):
			_events = int(arg.substr(9))
		elif arg.begins_with("--frames="):
			_frames = int(arg.substr(9))
	var main_path: String = str(ProjectSettings.get_setting("application/run/main_scene", ""))
	if main_path == "":
		_finish_defect("no-main-scene", "", 0)
		return
	var packed = load(main_path)
	if packed == null or not (packed is PackedScene):
		_finish_defect("main-scene-load-failed", main_path, 0)
		return
	var scene: Node = packed.instantiate()
	root.add_child(scene)
	_collect(scene)
	var rng := RandomNumberGenerator.new()
	rng.seed = _seed
	var span: int = max(1, _frames / max(1, _events))
	for i in range(_events):
		var action := "ui_right" if rng.randi_range(0, 1) == 1 else "ui_left"
		_schedule.append({"frame": i * span, "action": action})

func _collect(node: Node) -> void:
	if node is CharacterBody2D or node is CharacterBody3D:
		_bodies.append(node)
	for child in node.get_children():
		_collect(child)

func _process(_delta: float) -> bool:
	if _done:
		return true
	for entry in _schedule:
		if entry["frame"] == _frame:
			if _held != "":
				Input.action_release(_held)
			_held = entry["action"]
			Input.action_press(_held)
			print("ORVLET_PLAYTEST_INPUT frame=%d action=%s" % [_frame, _held])
	for body in _bodies:
		var id: int = body.get_instance_id()
		var position = body.global_position
		if _last.has(id):
			_travel[id] = float(_travel.get(id, 0.0)) + float(position.distance_to(_last[id]))
		_last[id] = position
	_frame += 1
	if _frame < _frames:
		return false
	if _held != "":
		Input.action_release(_held)
	for body in _bodies:
		if float(_travel.get(body.get_instance_id(), 0.0)) < 0.5:
			var script = body.get_script()
			var path: String = script.resource_path if script != null else ""
			_finish_defect("body-never-moves", path, _frame)
			return true
	print("ORVLET_PLAYTEST_OK frames=%d seed=%d" % [_frame, _seed])
	_done = true
	quit(0)
	return true

func _finish_defect(id: String, path: String, frame: int) -> void:
	var location := (" path=" + path) if path.begins_with("res://") else ""
	print("ORVLET_PLAYTEST_DEFECT id=%s%s frame=%d seed=%d" % [id, location, frame, _seed])
	_done = true
	quit(1)
`;

export interface GodotScriptError {
  message: string;
  /** Root-relative path from the `res://` location, when the error carries one. */
  path?: string;
  line?: number;
}

export interface GodotObservedDefect {
  defectId: string;
  /** Root-relative affected path from the instrumentation addon line. */
  path?: string;
  frame?: number;
  seed?: number;
}

export interface GodotPlaytestOutput {
  scriptErrors: GodotScriptError[];
  /** Scripted input events the runner reported, in order (`<frame>:<action>`). */
  inputEvents: string[];
  defects: GodotObservedDefect[];
  /** True when the instrumentation addon reported a clean bounded run. */
  playtestOk: boolean;
  framesObserved?: number;
}

const SCRIPT_ERROR_PATTERN =
  /SCRIPT ERROR:\s*([^\n]+)(?:\n\s*at:\s*[^\n]*\(res:\/\/([^:\n)]+):([0-9]+)\))?/gu;
const DEFECT_PATTERN =
  /^ORVLET_PLAYTEST_DEFECT\s+id=(\S+)(?:\s+path=res:\/\/(\S+))?(?:\s+frame=([0-9]+))?(?:\s+seed=([0-9]+))?/gmu;
const INPUT_PATTERN = /^ORVLET_PLAYTEST_INPUT\s+frame=([0-9]+)\s+action=(\S+)/gmu;
const OK_PATTERN = /^ORVLET_PLAYTEST_OK(?:\s+frames=([0-9]+))?(?:\s+seed=([0-9]+))?/mu;

/** Parses one bounded run's stdout and stderr into script errors and observed defects. */
export function parseGodotPlaytestOutput(stdout: string, stderr: string): GodotPlaytestOutput {
  const scriptErrors: GodotScriptError[] = [];
  for (const match of stderr.matchAll(SCRIPT_ERROR_PATTERN)) {
    const error: GodotScriptError = { message: (match[1] ?? "").trim() };
    if (match[2]) error.path = match[2];
    if (match[3]) error.line = Number.parseInt(match[3], 10);
    scriptErrors.push(error);
  }
  const defects: GodotObservedDefect[] = [];
  for (const match of stdout.matchAll(DEFECT_PATTERN)) {
    const defect: GodotObservedDefect = { defectId: match[1] ?? "" };
    if (match[2]) defect.path = match[2];
    if (match[3]) defect.frame = Number.parseInt(match[3], 10);
    if (match[4]) defect.seed = Number.parseInt(match[4], 10);
    defects.push(defect);
  }
  const inputEvents = [...stdout.matchAll(INPUT_PATTERN)].map((match) => `${match[1]}:${match[2]}`);
  const ok = OK_PATTERN.exec(stdout);
  const output: GodotPlaytestOutput = {
    scriptErrors,
    inputEvents,
    defects,
    playtestOk: ok !== null && defects.length === 0,
  };
  if (ok?.[1]) output.framesObserved = Number.parseInt(ok[1], 10);
  return output;
}
