import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineDownload } from "@orvlet/shared";
import { downloadBulkTargets } from "../src/settings/model-library/downloadBulk.js";

const at = (id: string, phase: string) => ({ id, phase }) as unknown as OrvletEngineDownload;
const list = [at("a", "downloading"), at("b", "queued"), at("c", "paused"), at("d", "failed"), at("e", "completed"), at("f", "cancelled")];
const ids = (action: "pause" | "resume" | "cancel") => downloadBulkTargets(list, action).map((d) => d.id);

test("bulk pause takes the running and queued downloads", () => assert.deepEqual(ids("pause"), ["a", "b"]));
test("bulk resume takes paused, failed and cancelled downloads (row 2464 retries a cancelled pull)", () => assert.deepEqual(ids("resume"), ["c", "d", "f"]));
test("bulk cancel takes everything unfinished", () => assert.deepEqual(ids("cancel"), ["a", "b", "c", "d"]));
