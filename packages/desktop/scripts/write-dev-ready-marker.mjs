import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const target = process.argv[2];
const readyMarkerNames = {
  main: ".main-build-ready",
  host: ".host-build-ready",
  preload: ".preload-build-ready",
  // scheduler It has become independent tsup target, onSuccess Call the same marker The script.
  // The old white list is missing target, causes production build in bundle After success, it remains unknown target and failure.
  scheduler: ".scheduler-build-ready",
};

if (!Object.hasOwn(readyMarkerNames, target)) {
  throw new Error(`unknown ready marker target: ${target ?? "<empty>"}`);
}

const readyMarkerPath = resolve(root, "out", readyMarkerNames[target]);

mkdirSync(dirname(readyMarkerPath), { recursive: true });

// tsup of CLI grade onSuccess It will be created by each sub-building separately, not represented desktop The entire construction is completed.
// Change here main/host/preload Each writes independently marker, dev.mjs It will start only after all three are ready Electron.
writeFileSync(readyMarkerPath, `${new Date().toISOString()}\n`, "utf8");
