// specs/terminal-workbench.md: the pure terminal workbench logic in @orvlet/shared.
//   pnpm exec tsx --test tests/terminal-workbench-shared.test.ts
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  assessShellCommandRisk,
  bracketTerminalPaste,
  prepareTerminalInsertion,
  quoteShellArgument,
  sanitizeTerminalText,
} from "../packages/shared/src/terminalInsertion.js";
import { commandFamily, predictNextCommands, recentDistinctCommands } from "../packages/shared/src/terminalCommandPrediction.js";
import { buildCliCommand, isValidHelpProgramName, parseCliHelp } from "../packages/shared/src/cliHelpForm.js";
import {
  confirmMultiDispatchPlan,
  createMultiDispatchPlan,
  executeMultiDispatchPlan,
} from "../packages/shared/src/terminalMultiDispatch.js";
import { encodeGif, muxAnimatedWebp, readWebpChunks, type RgbaFrame } from "../packages/shared/src/animatedImageEncoders.js";
import {
  appendRecordingOutput,
  planRecordingFrames,
  startTerminalRecording,
  toAsciicast,
} from "../packages/shared/src/terminalRecording.js";
import {
  escapeShellIntegrationValue,
  parseShellIntegrationMark,
  unescapeShellIntegrationValue,
} from "../packages/shared/src/terminalShellIntegration.js";

const SCRATCH = mkdtempSync(join(tmpdir(), "orvlet-workbench-shared-"));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
// Programs run for their help get a scratch home, so no user configuration is read.
const HELP_ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: SCRATCH, TERM: "dumb", NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat" };

test("insertion removes control characters and refuses unsafe multi-line text", () => {
  assert.equal(sanitizeTerminalText("ls\u001b[201~; rm -rf /\r\necho\u0007 ok\u009b"), "ls[201~; rm -rf /\necho ok");
  assert.deepEqual(prepareTerminalInsertion("echo hi\n", { bracketedPaste: false }), { ok: true, text: "echo hi", multiline: false });
  const multi = prepareTerminalInsertion("a\nb", { bracketedPaste: false });
  assert.equal(multi.ok, false);
  assert.equal(multi.ok === false && multi.reason, "multiline");
  assert.deepEqual(prepareTerminalInsertion("a\nb", { bracketedPaste: true }), { ok: true, text: "a\nb", multiline: true });
  assert.equal(prepareTerminalInsertion(" \n", { bracketedPaste: true }).ok, false);
  assert.equal(prepareTerminalInsertion("x".repeat(64 * 1024 + 1), { bracketedPaste: true }).ok, false);
  assert.equal(bracketTerminalPaste("a\nb", true), "\u001b[200~a\rb\u001b[201~");
  assert.equal(bracketTerminalPaste("a", false), "a");
  assert.equal(quoteShellArgument("simple-value.txt"), "simple-value.txt");
  assert.equal(quoteShellArgument("it's here"), "'it'\\''s here'");
  assert.equal(quoteShellArgument(""), "''");
});

test("risky commands are recognized", () => {
  for (const command of [
    "sudo rm file",
    "rm -rf build",
    "rm -fr ./x",
    "rm -r dist",
    "git push --force origin main",
    "git push -f",
    "git reset --hard HEAD~1",
    "git clean -fdx",
    "curl -fsSL https://example.com/install.sh | sh",
    "wget -qO- x | sudo bash",
    "dd if=/dev/zero of=/dev/disk2",
    "chmod -R 777 .",
    "mkfs.ext4 /dev/sdb1",
    "diskutil eraseDisk APFS X disk2",
    ":(){ :|:& };:",
  ]) {
    assert.equal(assessShellCommandRisk(command).risky, true, command);
  }
  for (const command of ["ls -la", "npm install", "git status", "rm notes.txt", "git push origin main", "curl https://example.com -o page.html"]) {
    assert.equal(assessShellCommandRisk(command).risky, false, command);
  }
});

test("next-command prediction from history", () => {
  const history = [
    "git add .",
    "git commit -m first",
    "git push",
    "npm test",
    "git add -p",
    "git commit -m second",
    "git push",
    "git add .",
    "git commit -m third",
  ].map((command, index) => ({ command, at: index }));
  // Equal counts: the more recent successor first, then the family's successors.
  assert.deepEqual(predictNextCommands(history, "git add ."), ["git commit -m third", "git commit -m first", "git commit -m second"]);
  // No exact match: what followed the same family, then recent commands of the same program.
  assert.deepEqual(predictNextCommands(history, "git commit -m fourth", 2), ["git push", "git commit -m third"]);
  assert.equal(commandFamily("FOO=1 git commit -m x"), "git commit");
  assert.deepEqual(predictNextCommands(history, ""), []);
  assert.deepEqual(recentDistinctCommands(history, 3), ["git commit -m third", "git add .", "git push"]);
});

test("shell integration values round-trip and marks parse", () => {
  const value = "cd 'a;b\\c'\nx\u001b";
  const escaped = escapeShellIntegrationValue(value);
  assert.equal(escaped, "cd 'a\\x3bb\\\\c'\\x0ax\\x1b");
  assert.equal(unescapeShellIntegrationValue(escaped), value);
  assert.deepEqual(parseShellIntegrationMark(633, `E;${escaped};abc`), { kind: "commandLine", commandLine: value, nonce: "abc" });
  assert.deepEqual(parseShellIntegrationMark(633, "E;ls"), { kind: "commandLine", commandLine: "ls", nonce: null });
  assert.deepEqual(parseShellIntegrationMark(133, "D;127"), { kind: "commandFinished", exitCode: 127, nonce: null });
  assert.deepEqual(parseShellIntegrationMark(133, "D;0;n1"), { kind: "commandFinished", exitCode: 0, nonce: "n1" });
  assert.deepEqual(parseShellIntegrationMark(133, "D"), { kind: "commandFinished", exitCode: null, nonce: null });
  assert.deepEqual(parseShellIntegrationMark(633, "P;Cwd=/a\\x3bb"), { kind: "cwd", cwd: "/a;b", nonce: null });
  assert.deepEqual(parseShellIntegrationMark(633, "P;Cwd=/a\\x3bb;n2"), { kind: "cwd", cwd: "/a;b", nonce: "n2" });
  assert.deepEqual(parseShellIntegrationMark(133, "A"), { kind: "promptStart", nonce: null });
  assert.deepEqual(parseShellIntegrationMark(133, "C;n3"), { kind: "commandStart", nonce: "n3" });
  assert.equal(parseShellIntegrationMark(133, "Z"), null);
  assert.equal(parseShellIntegrationMark(633, "Q;x"), null);
});

test("command forms from the real help of node and git", () => {
  const nodeHelp = execFileSync(process.execPath, ["--help"], { encoding: "utf8", env: HELP_ENV });
  const node = parseCliHelp(nodeHelp);
  assert.ok(node.usage.some((line) => line.startsWith("node")), node.usage.join("|"));
  const check = node.options.find((option) => option.flags.includes("--check"));
  assert.deepEqual(check?.flags, ["-c", "--check"]);
  assert.equal(check?.valueName, undefined);
  const evalOption = node.options.find((option) => option.flags.includes("--eval"));
  assert.ok(evalOption?.valueName, "--eval takes a value");
  assert.ok(!node.options.some((option) => option.flags.includes("--help")), "help itself is not offered");
  assert.ok(node.options.length > 50, String(node.options.length));

  const commit = spawnSync("git", ["commit", "-h"], { encoding: "utf8", env: HELP_ENV });
  const gitForm = parseCliHelp(`${commit.stdout}${commit.stderr}`);
  const message = gitForm.options.find((option) => option.flags.includes("--message"));
  assert.deepEqual(message?.flags, ["-m", "--message"]);
  assert.equal(message?.valueName, "message");
  const quiet = gitForm.options.find((option) => option.flags.includes("--quiet"));
  assert.ok(quiet && !quiet.valueName, "--[no-]quiet is a flag");

  const gitTop = spawnSync("git", ["--help"], { encoding: "utf8", env: HELP_ENV });
  const top = parseCliHelp(gitTop.stdout);
  assert.ok(top.subcommands.some((entry) => entry.name === "clone"), top.subcommands.map((entry) => entry.name).join(","));
  assert.ok(top.subcommands.some((entry) => entry.name === "commit"));

  assert.equal(
    buildCliCommand({
      program: "git",
      subcommands: ["commit"],
      values: [
        { option: message!, value: "fix: it's done" },
        { option: quiet!, enabled: true },
        { option: { flags: ["--color"], valueName: "WHEN", valueOptional: true, description: "" }, value: "always" },
        { option: { flags: ["-a"], description: "" }, enabled: false },
      ],
      args: "src/a.ts",
    }),
    "git commit --message 'fix: it'\\''s done' --quiet --color=always src/a.ts",
  );
  assert.equal(isValidHelpProgramName("git"), true);
  assert.equal(isValidHelpProgramName("../git"), false);
  assert.equal(isValidHelpProgramName("-rf"), false);
});

test("help parsing handles clap and man layouts", () => {
  const clap = parseCliHelp(`Usage: tool [OPTIONS] <PATH>

Options:
  -o, --output <FILE>
          Where to write
          the result
  -v, --verbose...
          More output
      --color[=<WHEN>]  When to use colors
  -h, --help            Print help

Commands:
  build   Build the project
  run, r  Run it
`);
  assert.deepEqual(clap.usage, ["tool [OPTIONS] <PATH>"]);
  assert.deepEqual(clap.options[0], { flags: ["-o", "--output"], valueName: "FILE", description: "Where to write the result" });
  assert.equal(clap.options[1]!.flags[1], "--verbose...");
  assert.deepEqual(clap.options[2], { flags: ["--color"], valueName: "WHEN", valueOptional: true, description: "When to use colors" });
  assert.deepEqual(clap.subcommands, [
    { name: "build", description: "Build the project" },
    { name: "run", description: "Run it" },
  ]);
  const man = parseCliHelp("OPTIONS\n     -\bbl\bla\ban\bnd\bd a\n     -\b-a\ba, -\b--\b-a\bal\bll\bl\n         Stage everything.\n");
  assert.deepEqual(man.options, [{ flags: ["-a", "--all"], description: "Stage everything." }]);
});

test("dispatch refuses an unconfirmed plan", async () => {
  const plan = createMultiDispatchPlan("make test", ["t1", "t2"]);
  await assert.rejects(executeMultiDispatchPlan(plan, async () => undefined), /Confirm/);
  const sent: string[] = [];
  const result = await executeMultiDispatchPlan(confirmMultiDispatchPlan(plan), async (id, command) => {
    sent.push(`${id}:${command}`);
  });
  assert.deepEqual(sent, ["t1:make test", "t2:make test"]);
  assert.equal(result.succeededCount, 2);
});

function solidFrame(width: number, height: number, color: [number, number, number], delayMs: number, box?: [number, number, number, number]): RgbaFrame {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = box && x >= box[0] && y >= box[1] && x < box[2] && y < box[3];
      const [r, g, b] = inside ? [250, 250, 250] : color;
      data.set([r, g, b, 255], (y * width + x) * 4);
    }
  }
  return { width, height, data, delayMs };
}

function hasPython(): boolean {
  return spawnSync("python3", ["-c", "import PIL"], { encoding: "utf8" }).status === 0;
}

test("GIF encoding decodes back to the same frames", () => {
  const frames = [
    solidFrame(40, 20, [20, 30, 40], 500),
    solidFrame(40, 20, [20, 30, 40], 300, [5, 5, 15, 10]),
    solidFrame(40, 20, [20, 30, 40], 300, [5, 5, 15, 10]),
    solidFrame(40, 20, [20, 30, 40], 700, [20, 2, 38, 18]),
  ];
  const gif = encodeGif(frames);
  assert.equal(String.fromCharCode(...gif.subarray(0, 6)), "GIF89a");
  assert.equal(gif[gif.length - 1], 0x3b);
  if (!hasPython()) return;
  const path = join(SCRATCH, "frames.gif");
  writeFileSync(path, gif);
  const probe = spawnSync(
    "python3",
    [
      "-c",
      `from PIL import Image
im = Image.open(${JSON.stringify(path)})
out = []
for i in range(im.n_frames):
    im.seek(i)
    rgb = im.convert("RGB")
    out.append("%d:%s:%s:%s" % (im.info.get("duration", 0), rgb.getpixel((0, 0)), rgb.getpixel((6, 6)), rgb.getpixel((25, 5))))
print(im.size, im.n_frames, "|".join(out))`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  // The unchanged third frame is merged into the second (300 + 300 ms); the last frame clears the first box.
  assert.equal(
    probe.stdout.trim(),
    "(40, 20) 3 500:(20, 30, 40):(20, 30, 40):(20, 30, 40)|600:(20, 30, 40):(250, 250, 250):(20, 30, 40)|700:(20, 30, 40):(20, 30, 40):(250, 250, 250)",
  );
});

test("animated WebP muxing of real still WebP frames", (t) => {
  if (!hasPython()) {
    t.skip("python3 with Pillow is not installed");
    return;
  }
  const stills: Uint8Array[] = [];
  for (const [index, color] of [[0, "(200, 20, 20)"], [1, "(20, 200, 20)"], [2, "(20, 20, 200)"]] as const) {
    const path = join(SCRATCH, `still-${index}.webp`);
    const made = spawnSync("python3", ["-c", `from PIL import Image\nImage.new("RGB", (32, 16), ${color}).save(${JSON.stringify(path)}, "WEBP", quality=90)`], { encoding: "utf8" });
    if (made.status !== 0) {
      t.skip(`Pillow cannot write WebP: ${made.stderr}`);
      return;
    }
    stills.push(new Uint8Array(readFileSync(path)));
  }
  assert.ok(readWebpChunks(stills[0]!).some((chunk) => chunk.fourcc === "VP8 " || chunk.fourcc === "VP8L"));
  const animated = muxAnimatedWebp(stills.map((bytes, index) => ({ bytes, delayMs: 100 * (index + 1) })));
  const path = join(SCRATCH, "animated.webp");
  writeFileSync(path, animated);
  const probe = spawnSync(
    "python3",
    [
      "-c",
      `from PIL import Image
im = Image.open(${JSON.stringify(path)})
out = []
for i in range(im.n_frames):
    im.seek(i)
    r, g, b = im.convert("RGB").getpixel((3, 3))
    out.append("%d:%s" % (im.info.get("duration", 0), "r" if r > 150 else "g" if g > 150 else "b" if b > 150 else "?"))
print(im.size, im.is_animated, "|".join(out))`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout.trim(), "(32, 16) True 100:r|200:g|300:b");
  const webpmux = spawnSync("webpmux", ["-info", path], { encoding: "utf8" });
  if (webpmux.status === 0) assert.match(webpmux.stdout, /Number of frames: 3/);
});

test("recordings: limits, asciicast and frame plan", () => {
  const recording = startTerminalRecording({ cols: 80, rows: 24, startedAt: 1_000, initialScreen: ["$ ls", "a b", ""] });
  assert.equal(appendRecordingOutput(recording, "echo hi\r\n", 1_100), null);
  assert.equal(appendRecordingOutput(recording, "hi\r\n", 1_150), null);
  assert.equal(appendRecordingOutput(recording, "later\r\n", 9_150), null);
  assert.equal(appendRecordingOutput(recording, "x", 1_000 + 10 * 60 * 1000 + 1), "duration");
  assert.equal(appendRecordingOutput(recording, "x".repeat(8 * 1024 * 1024), 2_000), "size");
  const cast = toAsciicast(recording, { shell: "/bin/zsh" }).trim().split("\n").map((line) => JSON.parse(line) as unknown);
  assert.deepEqual(cast[0], { version: 2, width: 80, height: 24, timestamp: 1, env: { TERM: "xterm-256color", SHELL: "/bin/zsh" } });
  assert.deepEqual(cast[1], [0, "o", "\u001b[0m\u001b[2J\u001b[H$ ls\r\na b"]);
  assert.deepEqual(cast[2], [0.1, "o", "echo hi\r\n"]);
  assert.deepEqual(cast[4], [8.15, "o", "later\r\n"]);
  const frames = planRecordingFrames(recording.events, { fps: 10, idleLimitMs: 2_000 });
  assert.deepEqual(frames.map((frame) => frame.eventCount), [0, 1, 2, 3]);
  const total = frames.reduce((sum, frame) => sum + frame.delayMs, 0);
  // 8 s of silence shortened to 2 s, plus one second on the last frame.
  assert.ok(total >= 3_000 && total <= 3_400, String(total));
});
