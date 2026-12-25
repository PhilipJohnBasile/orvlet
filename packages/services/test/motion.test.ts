// Run with: pnpm exec tsx --test packages/services/test/motion.test.ts
// Editable motion on the Host (specs/editable-motion.md): creation, scoped edits, stale/rebase
// protection, undo/redo, persistence across a store reopen, workspace isolation, and a real MP4
// export decoded with ffprobe/ffmpeg when installed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import {
  canonicalMotionJson,
  chartSnapshotResultText,
  evaluateMotionExportFrame,
  motionFrameCount,
  type MotionDocument,
} from "@orvlet/shared/motion";
import type { IArtifactService } from "../src/artifacts/artifact.js";
import { renderMotionFrame } from "../src/motion/motionRaster.js";
import { withMotion } from "../src/motion/motionService.js";

const run = promisify(execFile);
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const rows = [
  { label: "North", value: 40 },
  { label: "South", value: 25 },
  { label: "West", value: 60 },
];
const snapshot = () => ({
  chartId: "chart-1",
  title: "Revenue by region",
  sourceHash: sha("source"),
  queryHash: sha("query"),
  resultHash: sha(chartSnapshotResultText(rows)),
  rows,
});

function png(width: number, height: number, pixel: (x: number, y: number) => [number, number, number, number]): Buffer {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const at = y * (width * 4 + 1) + 1 + x * 4;
      raw.set(pixel(x, y), at);
    }
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length);
    head.write(type, 4, "latin1");
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "latin1"), body])) >>> 0);
    return Buffer.concat([head, body, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-motion-"));
  const tasks = new Set(["task-a:/work/a", "task-b:/work/b", "task-a:remote-1"]);
  const make = (now = () => 1_000) =>
    withMotion({} as IArtifactService, {
      rootDir: join(dir, "store"),
      now,
      isTaskWorkspace: async ({ taskId, workspacePath, workspaceIdentity }) =>
        tasks.has(`${taskId}:${workspaceIdentity?.trim() || workspacePath}`),
    });
  return { dir, make, service: make() };
}
const A = { taskId: "task-a", workspacePath: "/work/a" };

test("create is idempotent per request, validates, and a new service instance reopens the same state", async () => {
  const { dir, make, service } = await fixture();
  try {
    const first = await service.createMotion!({ ...A, requestId: "r1", snapshot: snapshot() });
    assert.equal(first.created, true);
    assert.equal(first.canUndo, false);
    const again = await service.createMotion!({ ...A, requestId: "r1", snapshot: snapshot() });
    assert.equal(again.created, false);
    assert.equal(again.docId, first.docId);
    assert.equal(again.versionHash, first.versionHash);
    assert.equal((await service.listMotion!(A)).length, 1);
    await assert.rejects(service.createMotion!({ ...A, requestId: "r2", document: { schema: 1 } }));
    await assert.rejects(
      service.createMotion!({ ...A, requestId: "r3", snapshot: { ...snapshot(), rows: [{ label: "North", value: 1 }] } }),
      /result hash/,
    );
    const reopened = await make().readMotion!({ ...A, docId: first.docId });
    assert.deepEqual(reopened.document, first.document);
    assert.deepEqual(reopened.document.source, {
      kind: "chart-snapshot",
      chartId: "chart-1",
      sourceHash: sha("source"),
      queryHash: sha("query"),
      resultHash: sha(chartSnapshotResultText(rows)),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("edits are scoped, versioned and undoable; stale and conflicting edits keep the draft", async () => {
  const { dir, service } = await fixture();
  try {
    const v1 = await service.createMotion!({ ...A, requestId: "r1", snapshot: snapshot() });
    const v2 = await service.editMotion!({
      ...A,
      docId: v1.docId,
      baseVersionHash: v1.versionHash,
      operations: [{ op: "setChartPoint", elementId: "chart", label: "South", value: 30 }],
    });
    assert.notEqual(v2.versionHash, v1.versionHash);
    assert.equal(v2.canUndo, true);
    assert.equal(v2.versions.length, 2);
    // Only the target changed.
    const strip = (document: MotionDocument) => {
      const copy = structuredClone(document);
      const chart = copy.scenes[0]!.elements[1]!;
      if (chart.type === "chart") chart.points = chart.points.filter((point) => point.label !== "South");
      return canonicalMotionJson(copy);
    };
    assert.equal(strip(v1.document), strip(v2.document));

    // Stale base without rebase: refused, nothing written, draft returned.
    const ops = [{ op: "setText" as const, elementId: "title", text: "Mine" }];
    const stale = await service
      .editMotion!({ ...A, docId: v1.docId, baseVersionHash: v1.versionHash, operations: ops })
      .catch((error: unknown) => error as Error & { code: string; draft: unknown; headHash: string });
    assert.match((stale as Error).message, /Motion edit is stale/);
    assert.equal((stale as { code: string }).code, "stale");
    assert.deepEqual((stale as { draft: unknown }).draft, ops);
    assert.equal((await service.readMotion!({ ...A, docId: v1.docId })).headHash, v2.versionHash);

    // Rebase with an unrelated target applies onto the head and keeps the other edit.
    const v3 = await service.editMotion!({ ...A, docId: v1.docId, baseVersionHash: v1.versionHash, operations: ops, rebase: true });
    const chart = v3.document.scenes[0]!.elements[1]!;
    assert.equal(chart.type === "chart" && chart.points.find((point) => point.label === "South")!.value, 30);
    const title = v3.document.scenes[0]!.elements[0]!;
    assert.equal(title.type === "text" && title.text, "Mine");

    // A rebase onto a target that changed is a conflict.
    await assert.rejects(
      service.editMotion!({
        ...A,
        docId: v1.docId,
        baseVersionHash: v2.versionHash,
        operations: [{ op: "setText", elementId: "title", text: "Other" }, { op: "setChartPoint", elementId: "chart", label: "North", value: 1 }],
        rebase: true,
      }).catch((error: Error) => {
        assert.match(error.message, /Motion edit conflicts: element:title/);
        throw error;
      }),
    );

    // Undo and redo walk the chain; a new edit clears redo; history is never rewritten.
    const undone = await service.undoMotion!({ ...A, docId: v1.docId, expectedHeadHash: v3.versionHash });
    assert.equal(undone.versionHash, v2.versionHash);
    assert.equal(undone.canRedo, true);
    const redone = await service.redoMotion!({ ...A, docId: v1.docId, expectedHeadHash: undone.versionHash });
    assert.equal(redone.versionHash, v3.versionHash);
    await service.undoMotion!({ ...A, docId: v1.docId, expectedHeadHash: v3.versionHash });
    const branch = await service.editMotion!({
      ...A,
      docId: v1.docId,
      baseVersionHash: v2.versionHash,
      operations: [{ op: "setInput", name: "total", value: 7 }],
    });
    assert.equal(branch.canRedo, false);
    assert.equal(branch.versions.length, 4);
    await assert.rejects(service.undoMotion!({ ...A, docId: v1.docId, expectedHeadHash: v1.versionHash }), /stale/);
    // An old version stays readable.
    assert.deepEqual((await service.readMotion!({ ...A, docId: v1.docId, versionHash: v1.versionHash })).document, v1.document);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a task outside the workspace and a different remote identity cannot reach the document", async () => {
  const { dir, service } = await fixture();
  try {
    const made = await service.createMotion!({ ...A, requestId: "r1", snapshot: snapshot() });
    await assert.rejects(service.readMotion!({ taskId: "task-a", workspacePath: "/work/b", docId: made.docId }), /does not belong/);
    await assert.rejects(service.listMotion!({ taskId: "task-x", workspacePath: "/work/a" }), /does not belong/);
    // Same path, different remote identity: not the same workspace (different task key).
    const remote = { taskId: "task-a", workspacePath: "/work/a", workspaceIdentity: "remote-1" };
    await assert.rejects(service.readMotion!({ ...remote, docId: made.docId }), /Unknown motion document/);
    assert.deepEqual(await service.listMotion!(remote), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("assets are verified against their declared hash, size and dimensions", async () => {
  const { dir, service } = await fixture();
  try {
    const made = await service.createMotion!({ ...A, requestId: "r1", snapshot: snapshot() });
    const image = png(4, 2, (x) => [x * 60, 100, 200, 255]);
    const op = {
      op: "addAsset" as const,
      assetId: "logo",
      sha256: sha(image),
      mediaType: "image/png" as const,
      bytes: image.length,
      width: 4,
      height: 2,
    };
    await assert.rejects(
      service.editMotion!({ ...A, docId: made.docId, baseVersionHash: made.versionHash, operations: [{ ...op, width: 5 }], assets: { logo: image.toString("base64") } }),
      /dimensions/,
    );
    await assert.rejects(
      service.editMotion!({ ...A, docId: made.docId, baseVersionHash: made.versionHash, operations: [{ ...op, sha256: sha("x") }], assets: { logo: image.toString("base64") } }),
      /hash and size/,
    );
    await assert.rejects(service.editMotion!({ ...A, docId: made.docId, baseVersionHash: made.versionHash, operations: [op] }), /image data/);
    const added = await service.editMotion!({
      ...A,
      docId: made.docId,
      baseVersionHash: made.versionHash,
      operations: [op],
      assets: { logo: image.toString("base64") },
    });
    assert.equal(added.document.assets.logo!.sha256, sha(image));
    const read = await service.readMotionAsset!({ ...A, docId: made.docId, assetId: "logo" });
    assert.equal(sha(Buffer.from(read.dataBase64, "base64")), sha(image));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function haveFfprobe(): Promise<boolean> {
  return run("ffprobe", ["-version"]).then(() => true, () => false);
}

test("exports the exact stored version to a decodable MP4 with correct timing, size and content", async (t) => {
  const { dir, service } = await fixture();
  try {
    const made = await service.createMotion!({ ...A, requestId: "r1", snapshot: snapshot() });
    const image = png(8, 8, (x, y) => [x < 4 ? 220 : 20, y < 4 ? 220 : 20, 40, 255]);
    const withImage = await service.editMotion!({
      ...A,
      docId: made.docId,
      baseVersionHash: made.versionHash,
      operations: [
        { op: "addAsset", assetId: "logo", sha256: sha(image), mediaType: "image/png", bytes: image.length, width: 8, height: 8 },
        {
          op: "addElement",
          sceneId: "scene-summary",
          element: { id: "logo-el", type: "image", assetId: "logo", x: 500, y: 20, w: 80, h: 80, opacity: 1, animations: [] },
        },
      ],
      assets: { logo: image.toString("base64") },
    });
    // A later edit must not change what an export of the earlier version produces.
    const later = await service.editMotion!({
      ...A,
      docId: made.docId,
      baseVersionHash: withImage.versionHash,
      operations: [{ op: "setInput", name: "total", value: 999 }],
    });
    const destination = join(dir, "out.mp4");
    const result = await service.exportMotion!({ ...A, docId: made.docId, versionHash: withImage.versionHash, destinationPath: destination });
    assert.equal(result.frames, motionFrameCount(withImage.document));
    assert.equal(result.record.versionHash, withImage.versionHash);
    assert.notEqual(result.record.versionHash, later.versionHash);
    const bytes = await readFile(destination);
    assert.equal(sha(bytes), result.sha256);
    assert.equal(bytes.toString("latin1", 4, 8), "ftyp");
    assert.equal((await service.readMotion!({ ...A, docId: made.docId })).exports.length, 1);
    // Existing destination is never replaced.
    await assert.rejects(
      service.exportMotion!({ ...A, docId: made.docId, versionHash: withImage.versionHash, destinationPath: destination }),
      /already exists/,
    );
    assert.equal(sha(await readFile(destination)), result.sha256);
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".part")), []);

    if (!(await haveFfprobe())) return t.skip("ffprobe not installed");
    const probe = JSON.parse(
      (await run("ffprobe", ["-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", destination])).stdout,
    );
    const stream = probe.streams[0];
    assert.equal(stream.codec_name, "h264");
    assert.equal(stream.profile, "Baseline");
    assert.equal(stream.width, 640);
    assert.equal(stream.height, 360);
    assert.equal(stream.nb_read_frames, "75");
    assert.equal(stream.avg_frame_rate, "15/1");
    assert.ok(Math.abs(Number(probe.format.duration) - 5) < 0.01, `duration ${probe.format.duration}`);
    assert.equal(probe.streams.length, 1, "silent: no audio stream");

    // Decode frames and compare them with the rasterizer's own pixels (YUV round trip tolerance).
    const decode = async (index: number) => {
      const out = await run(
        "ffmpeg",
        ["-v", "error", "-i", destination, "-vf", `select=eq(n\\,${index})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      );
      return out.stdout as unknown as Buffer;
    };
    const assets = new Map([["logo", { width: 8, height: 8, rgba: new Uint8Array(0) }]]);
    void assets;
    for (const index of [0, 20, 74]) {
      const decoded = await decode(index);
      assert.equal(decoded.length, 640 * 360 * 3);
      const expected = renderMotionFrame(evaluateMotionExportFrame(withImage.document, index), await decodeAssets(service, A, made.docId));
      let total = 0;
      for (let pixel = 0; pixel < 640 * 360; pixel += 1)
        for (let channel = 0; channel < 3; channel += 1)
          total += Math.abs(decoded[pixel * 3 + channel]! - expected.data[pixel * 4 + channel]!);
      const mean = total / (640 * 360 * 3);
      assert.ok(mean < 2.5, `frame ${index} mean abs error ${mean}`);
    }
    // Frames at different times really differ (the animation moves).
    assert.notEqual(sha(await decode(2)), sha(await decode(30)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function decodeAssets(service: IArtifactService, scope: typeof A, docId: string) {
  const { decodePng } = await import("../src/motion/motionRaster.js");
  const read = await service.readMotionAsset!({ ...scope, docId, assetId: "logo" });
  return new Map([["logo", await decodePng(Buffer.from(read.dataBase64, "base64"))]]);
}

test("cancellation stops the encoder and removes only its own partial file; an unrelated file stays", async () => {
  const { dir, service } = await fixture();
  try {
    const made = await service.createMotion!({ ...A, requestId: "r1", snapshot: snapshot() });
    const unrelated = join(dir, "other.part");
    await writeFile(unrelated, "keep");
    const destination = join(dir, "cancelled.mp4");
    const job = service.exportMotion!({ ...A, docId: made.docId, versionHash: made.versionHash, destinationPath: destination, jobId: "j1" });
    // Wait for the part file to appear, then cancel.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if ((await readdir(dir)).some((name) => name.startsWith(".cancelled.mp4.") && name.endsWith(".part"))) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const cancelled = await service.cancelMotionExport!({ ...A, docId: made.docId, jobId: "j1" });
    assert.equal(cancelled.cancelled, true);
    await assert.rejects(job, /cancelled/);
    assert.equal(await stat(destination).then(() => true, () => false), false);
    assert.deepEqual((await readdir(dir)).sort(), ["other.part", "store"]);
    assert.equal(await readFile(unrelated, "utf8"), "keep");
    assert.equal((await service.readMotion!({ ...A, docId: made.docId })).exports.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("non-ASCII text is disclosed and blocks export until accepted", async () => {
  const { dir, service } = await fixture();
  try {
    const made = await service.createMotion!({ ...A, requestId: "r1", snapshot: snapshot() });
    const edited = await service.editMotion!({
      ...A,
      docId: made.docId,
      baseVersionHash: made.versionHash,
      operations: [{ op: "setText", elementId: "title", text: "Ventes \u00e9t\u00e9" }],
    });
    const destination = join(dir, "d.mp4");
    const refused = await service
      .exportMotion!({ ...A, docId: made.docId, versionHash: edited.versionHash, destinationPath: destination })
      .catch((error: Error & { disclosures?: unknown[] }) => error);
    assert.match((refused as Error).message, /cannot draw faithfully/);
    assert.equal((refused as { disclosures: unknown[] }).disclosures.length, 1);
    assert.equal(await stat(destination).then(() => true, () => false), false);
    const accepted = await service.exportMotion!({
      ...A,
      docId: made.docId,
      versionHash: edited.versionHash,
      destinationPath: destination,
      acceptDisclosures: true,
    });
    assert.equal(accepted.acceptedDisclosures.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the local route makes no network request while creating, editing and exporting", async () => {
  const { dir, service } = await fixture();
  const originalFetch = globalThis.fetch;
  const originalConnect = net.Socket.prototype.connect;
  let attempts = 0;
  globalThis.fetch = (() => {
    attempts += 1;
    throw new Error("network blocked");
  }) as typeof fetch;
  net.Socket.prototype.connect = function () {
    attempts += 1;
    throw new Error("network blocked");
  } as typeof net.Socket.prototype.connect;
  try {
    const made = await service.createMotion!({ ...A, requestId: "r1", snapshot: snapshot() });
    await service.editMotion!({ ...A, docId: made.docId, baseVersionHash: made.versionHash, operations: [{ op: "setInput", name: "total", value: 1 }] });
    await service.exportMotion!({ ...A, docId: made.docId, versionHash: made.versionHash, destinationPath: join(dir, "n.mp4") });
    assert.equal(attempts, 0);
  } finally {
    globalThis.fetch = originalFetch;
    net.Socket.prototype.connect = originalConnect;
    await rm(dir, { recursive: true, force: true });
  }
});
