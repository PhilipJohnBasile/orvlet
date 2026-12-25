// Row 2849: one native host of the generated game, proven through the Host's own requests (create, build, export<Platform>)
// on a dedicated orvlet-named simulator or emulator that is shut down and deleted afterwards.
// Run (exclusive, one platform per run): lane.sh run q-build-a -- timeout 2400 node --import tsx tests/fixtures/game-hosts-real.q-build-a.mjs <ios|tvos|android> <out dir>
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGameEngine } from "../../packages/services/src/game-engine/gameEngineHost.ts";

const platform = process.argv[2];
const out = process.argv[3];
if (!["ios", "tvos", "android"].includes(platform) || !out) throw new Error("usage: game-hosts-real.q-build-a.mjs <ios|tvos|android> <out dir>");
await mkdir(out, { recursive: true });
const ws = await mkdtemp(join(tmpdir(), `orvlet-game-${platform}-`));
const engine = createGameEngine(async () => true, { rootDir: () => join(ws, ".data"), env: () => process.env });
const started = Date.now();
try {
  const created = await engine.handle({ taskId: "task-1", workspacePath: ws, request: { kind: "create", name: "Star Runner", target: platform === "ios" ? "ios-simulator" : platform === "tvos" ? "appletv" : "android" } });
  if (created.kind !== "project") throw new Error("create did not return a project");
  const built = await engine.handle({ taskId: "task-1", workspacePath: ws, request: { kind: "build", projectId: created.project.id } });
  if (built.kind !== "build" || !built.result.ok) throw new Error(`build failed: ${JSON.stringify(built).slice(0, 400)}`);
  if (process.argv[4] === "--build-only") {
    console.log("OK build-only: the game builds");
    process.exit(0);
  }
  const kind = platform === "ios" ? "exportIos" : platform === "tvos" ? "exportTvos" : "exportAndroid";
  const result = await engine.handle({ taskId: "task-1", workspacePath: ws, request: { kind, projectId: created.project.id } });
  const root = await realpath(join(ws, created.project.folder));
  const folder = platform === "ios" ? "ios-tests" : platform === "tvos" ? "tvos-tests" : "android-tests";
  const stem = platform === "ios" ? "ios" : platform === "tvos" ? "tvos" : "android";
  const selfTest = JSON.parse(await readFile(join(root, ".orvlet/game/", folder, `${stem}-self-test.json`), "utf8"));
  const shotName = platform === "android" ? "android-emulator.png" : `${stem}-simulator.png`;
  await copyFile(join(root, ".orvlet/game/", folder, shotName), join(out, shotName)).catch(() => undefined);
  const receipt = { platform, seconds: Math.round((Date.now() - started) / 1000), response: { ...result, path: String(result.path ?? "").replace(ws, "<workspace>") }, selfTest };
  await writeFile(join(out, `${platform}-receipt.json`), `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  if (!(selfTest.frames > 30)) throw new Error(`the ${platform} app did not play: ${JSON.stringify(selfTest).slice(0, 300)}`);
  console.log(`OK ${platform}: ${selfTest.frames} frames, renderer ${selfTest.renderer}, screen ${JSON.stringify(selfTest.screen)}`);
} finally {
  await engine.stopAll();
  await rm(ws, { recursive: true, force: true });
}
