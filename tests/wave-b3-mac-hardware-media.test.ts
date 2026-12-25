import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDocumentScan, type DocumentScanPorts } from "../packages/desktop/src/main/documentScan.js";
import { createIdleTaskPowerThrottleMonitor, type BackgroundPowerThrottleState } from "../packages/desktop/src/main/idleTaskSignals.js";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return { url: "data:text/javascript,export const BrowserWindow={fromWebContents:()=>null};export const clipboard={};export const dialog={};export const ipcMain={handle(){}};export const nativeImage={};export const screen={};export const shell={};", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { queryDisplayEdrCapability, resolveHdrPeakNitsWithHeadroom } = await import(
  "../packages/desktop/src/main/orvletEngineImages.js"
);

class FakePowerMonitor {
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  idleTime = 10;
  onBattery = false;
  thermal = "nominal";
  getSystemIdleTime() { return this.idleTime; }
  isOnBatteryPower() { return this.onBattery; }
  getCurrentThermalState() { return this.thermal; }
  on(event: string, listener: (...args: unknown[]) => void) {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    set.add(listener);
  }
  off(event: string, listener: (...args: unknown[]) => void) { this.listeners.get(event)?.delete(listener); }
  emit(event: string, ...args: unknown[]) { for (const cb of this.listeners.get(event) ?? []) cb(...args); }
  listenerCount(event: string) { return this.listeners.get(event)?.size ?? 0; }
}

test("idleTaskSignals powerMonitor throttle controller reacts to thermal, battery, AC, and speed-limit events", () => {
  const powerMonitor = new FakePowerMonitor();
  let lowPowerMode = false;
  let clock = 1_000;
  const controller = createIdleTaskPowerThrottleMonitor({
    powerMonitor,
    platform: "darwin",
    isLowPowerMode: () => lowPowerMode,
    now: () => ++clock,
  });
  const states: BackgroundPowerThrottleState[] = [];
  const unsubscribe = controller.subscribe((state) => states.push(state));

  assert.equal(states.at(-1)?.shouldPauseBackground, false);
  assert.equal(states.at(-1)?.backoffFactor, 1);

  powerMonitor.emit("thermal-state-change", "serious");
  assert.equal(states.at(-1)?.thermalState, "serious");
  assert.equal(states.at(-1)?.shouldPauseBackground, true);
  assert.equal(states.at(-1)?.backoffFactor, 3);

  powerMonitor.emit("thermal-state-change", "nominal");
  powerMonitor.emit("on-battery");
  assert.equal(states.at(-1)?.onBatteryPower, true);
  assert.equal(states.at(-1)?.shouldPauseBackground, false);
  assert.equal(states.at(-1)?.backoffFactor, 2);

  powerMonitor.emit("speed-limit-change", 40);
  assert.equal(states.at(-1)?.speedLimit, 40);
  assert.equal(states.at(-1)?.shouldPauseBackground, true);
  assert.equal(states.at(-1)?.backoffFactor, 4);

  powerMonitor.emit("speed-limit-change", 100);
  powerMonitor.emit("on-ac");
  lowPowerMode = true;
  controller.refresh();
  assert.equal(states.at(-1)?.shouldPauseBackground, true);
  assert.ok(states.at(-1)?.reasons.includes("low-power-mode"));

  unsubscribe();
  controller.dispose();
  assert.equal(powerMonitor.listenerCount("thermal-state-change"), 0);
  assert.equal(powerMonitor.listenerCount("speed-limit-change"), 0);
});

test("orvletEngineImages queries XDR 16.0x headroom capability and guards HDR peak nits", () => {
  const xdrDisplay = {
    depthPerComponent: 10,
    displayFrequency: 120,
    label: "Built-in Liquid Retina XDR Display",
  } as Electron.Display;
  const sdrDisplay = {
    depthPerComponent: 8,
    displayFrequency: 60,
    label: "Standard SDR Monitor",
  } as Electron.Display;

  const xdrCap = queryDisplayEdrCapability({
    screenApi: { getPrimaryDisplay: () => xdrDisplay, getDisplayMatching: () => xdrDisplay },
  });
  assert.equal(xdrCap.hasXdrHeadroom, true);
  assert.equal(xdrCap.maxEdrHeadroom, 16.0);
  assert.equal(xdrCap.maxPeakNits, 3248);

  const sdrCap = queryDisplayEdrCapability({
    screenApi: { getPrimaryDisplay: () => sdrDisplay, getDisplayMatching: () => sdrDisplay },
  });
  assert.equal(sdrCap.hasXdrHeadroom, false);
  assert.equal(sdrCap.maxEdrHeadroom, 1.0);
  assert.equal(sdrCap.maxPeakNits, 203);

  // Offline file creation honors requested 1000 nits even on an SDR monitor unless clamped.
  assert.deepEqual(resolveHdrPeakNitsWithHeadroom(1000, sdrCap), { peakNits: 1000, clampedToDisplay: false });
  assert.deepEqual(resolveHdrPeakNitsWithHeadroom(1000, sdrCap, { clampToDisplayHeadroom: true }), {
    peakNits: 203,
    clampedToDisplay: true,
  });
});

test("documentScan camera discovery, single-shot capture, autoDeskew, and barcode/structured metadata flow cleanly", async () => {
  const removedFolders: string[] = [];
  const manifestWrites: string[] = [];
  let folderSeq = 0;
  let capturedArgs: string[] = [];
  let runArgs: string[] = [];

  const ports: DocumentScanPorts = {
    pickImages: async () => null,
    pickSavePath: async () => null,
    stat: async () => ({ isFile: true, size: 1024 }),
    thumbnail: async () => ({ dataUrl: "data:image/jpeg;base64,ZmFrZQ==", width: 800, height: 600 }),
    helperPath: async () => "/usr/bin/fake-pdf-text",
    createJobFolder: async () => `/tmp/scan-job-${++folderSeq}`,
    writeFile: async (_path, contents) => { manifestWrites.push(contents); },
    readFile: async () => Uint8Array.from([1, 2, 3]),
    fileSize: async () => 2048,
    copyFile: async () => {},
    removeFolder: async (folder) => { removedFolders.push(folder); },
    runHelper: async (_helper, args) => {
      if (args[0] === "--list-cameras") {
        return {
          stopped: false,
          lastLine: JSON.stringify({
            ok: true,
            authorizationStatus: "authorized",
            cameras: [
              { id: "cam-continuity", name: "iPhone Camera", kind: "continuity", deviceType: "continuityCamera", isConnected: true, isSuspended: false },
              { id: "cam-desk", name: "Desk View Camera", kind: "desk_view", deviceType: "deskViewCamera", isConnected: true, isSuspended: false },
            ],
          }),
        };
      }
      if (args[0] === "--capture-camera") {
        capturedArgs = args;
        return {
          stopped: false,
          lastLine: JSON.stringify({
            ok: true,
            deviceId: "cam-continuity",
            deviceName: "iPhone Camera",
            kind: "continuity",
            path: args[args.indexOf("--output") + 1],
            width: 1920,
            height: 1440,
            lensSmudge: { detected: false, confidence: 0.02 },
          }),
        };
      }
      runArgs = args;
      return {
        stopped: false,
        lastLine: JSON.stringify({
          ok: true,
          pageCount: 1,
          pages: [{
            page: 1,
            pdfText: "Invoice 42",
            preview: "page-1.jpg",
            width: 612,
            height: 792,
            structuredText: "# Invoice 42\n\n| Item | Qty |\n| --- | --- |\n| Widget | 2 |" + "x".repeat(21_000),
            barcodes: [
              { payload: "https://orvlet.local/inv/42", symbology: "qr", confidence: 0.99 },
              ...Array.from({ length: 40 }, () => ({ payload: "x".repeat(3_000), symbology: "qr", confidence: 1 })),
            ],
          }],
        }),
      };
    },
  };

  const scan = createDocumentScan(ports);
  const camList = await scan.listCameras();
  assert.equal(camList.ok, true);
  assert.equal(camList.cameras?.length, 2);
  assert.equal(camList.cameras?.[0]?.kind, "continuity");

  const captured = await scan.captureCameraPage(1, { deviceId: "cam-continuity" });
  assert.equal(captured.ok, true);
  assert.ok(captured.page?.pageId);
  assert.equal(captured.deviceName, "iPhone Camera");
  assert.deepEqual(captured.lensSmudge, { detected: false, confidence: 0.02 });
  assert.ok(capturedArgs.includes("--device-id"));

  const runResult = await scan.run(
    1,
    { jobId: "job_12345678", autoDeskew: true, pages: [{ pageId: captured.page!.pageId, rotation: 0, crop: { top: 0, right: 0, bottom: 0, left: 0 } }] },
    () => {},
  );
  assert.equal(runResult.ok, true);
  assert.equal(runResult.pages[0]?.barcodes?.[0]?.payload, "https://orvlet.local/inv/42");
  assert.equal(runResult.pages[0]?.barcodes?.length, 32);
  assert.equal(runResult.pages[0]?.barcodes?.[1]?.payload.length, 2_048);
  assert.equal(runResult.pages[0]?.structuredText?.length, 20_000);
  assert.match(runResult.pages[0]?.structuredText ?? "", /\| Item \| Qty \|/u);
  assert.equal(scan.getResultAnalysis(2, runResult.resultId), null);
  const otherOwner = await scan.run(2, {
    jobId: "job_87654321",
    pages: [{ pageId: captured.page.pageId, rotation: 0, crop: { top: 0, right: 0, bottom: 0, left: 0 } }],
  }, () => {});
  assert.equal(otherOwner.ok, false);
  assert.ok(runArgs.includes("--auto-deskew"));
  assert.match(manifestWrites[0] ?? "", /"autoDeskew":true/u);

  const analysis = scan.getResultAnalysis(1, runResult.resultId);
  assert.equal(analysis?.length, 1);
  assert.equal(analysis?.[0]?.barcodes[0]?.payload, "https://orvlet.local/inv/42");
  assert.match(analysis?.[0]?.structuredText ?? "", /\| Item \| Qty \|/u);

  await scan.discard(1, { resultId: runResult.resultId, releaseSelection: true });
  assert.ok(removedFolders.includes("/tmp/scan-job-1"));
  assert.ok(removedFolders.includes("/tmp/scan-job-2"));
});

test("compiled orvlet-pdf-text exercises camera discovery, barcode, auto-deskew, structured OCR, and VideoToolbox video frames", (t) => {
  const helperPath = join(process.cwd(), "packages/desktop/resources/pdf-text/orvlet-pdf-text");
  try {
    accessSync(helperPath, constants.X_OK);
  } catch {
    t.skip("orvlet-pdf-text binary not built");
    return;
  }
  const workDir = mkdtempSync(join(tmpdir(), "orvlet-wave-b3-"));
  try {
    // 1. Camera discovery (must not crash or prompt).
    const camOut = JSON.parse(execFileSync(helperPath, ["--list-cameras"], { encoding: "utf8" }));
    assert.equal(camOut.ok, true);
    assert.ok(["not_determined", "authorized", "denied", "restricted", "unknown"].includes(camOut.authorizationStatus));
    assert.ok(Array.isArray(camOut.cameras));

    // 2. Camera capture without TCC authorization must fail closed (unless already authorized in host).
    if (camOut.authorizationStatus !== "authorized") {
      try {
        execFileSync(helperPath, ["--capture-camera", "--output", join(workDir, "denied.jpg")], { encoding: "utf8" });
        assert.fail("expected camera capture to fail closed when not authorized");
      } catch (err) {
        const stdout = (err as { stdout?: Buffer | string }).stdout?.toString() ?? "";
        const parsed = JSON.parse(stdout.trim());
        assert.equal(parsed.ok, false);
        assert.equal(parsed.code, "camera_permission_denied");
      }
    }

    // 3. Build a real PNG fixture (document text + QR code) and a short H.264 MOV fixture via Swift.
    const fixtureScript = join(workDir, "make-fixtures.swift");
    const docPng = join(workDir, "doc-qr.png");
    const videoMov = join(workDir, "clip.mov");
    writeFileSync(fixtureScript, `
import AppKit
import AVFoundation
import CoreImage
import CoreMedia
import CoreVideo
import Foundation

// 1) White document card inside dark border containing heading + text + QR code.
let width = 800, height = 600
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
let ctx = NSGraphicsContext(bitmapImageRep: rep)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = ctx
NSColor(calibratedWhite: 0.12, alpha: 1).setFill()
NSRect(x: 0, y: 0, width: width, height: height).fill()
NSColor.white.setFill()
NSRect(x: 60, y: 50, width: 680, height: 500).fill()
let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 28), .foregroundColor: NSColor.black]
("Quarterly Hardware Report\\n- ProMotion 120Hz\\n- VideoToolbox HEVC" as NSString).draw(at: NSPoint(x: 90, y: 380), withAttributes: attrs)
if let filter = CIFilter(name: "CIQRCodeGenerator") {
  filter.setValue(Data("https://orvlet.local/qr-ok".utf8), forKey: "inputMessage")
  if let ciImg = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 6, y: 6)),
     let cg = CIContext().createCGImage(ciImg, from: ciImg.extent) {
    NSGraphicsContext.current?.cgContext.draw(cg, in: CGRect(x: 100, y: 90, width: 160, height: 160))
  }
}
NSGraphicsContext.restoreGraphicsState()
try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: ${JSON.stringify(docPng)}))

// 2) Short 2-second H.264 video at 120x90.
let writer = try AVAssetWriter(outputURL: URL(fileURLWithPath: ${JSON.stringify(videoMov)}), fileType: .mov)
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 128, AVVideoHeightKey: 96])
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
  kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB, kCVPixelBufferWidthKey as String: 128, kCVPixelBufferHeightKey as String: 96,
])
writer.add(input); writer.startWriting(); writer.startSession(atSourceTime: .zero)
for i in 0..<24 {
  while !input.isReadyForMoreMediaData { Thread.sleep(forTimeInterval: 0.005) }
  var pb: CVPixelBuffer?
  CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &pb)
  if let pb { adaptor.append(pb, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: 12)) }
}
input.markAsFinished()
let sema = DispatchSemaphore(value: 0)
writer.finishWriting { sema.signal() }
sema.wait()
`);
    execFileSync("swift", [fixtureScript], { encoding: "utf8" });

    // Structured OCR via --image --structured
    const ocrOut = JSON.parse(execFileSync(helperPath, ["--image", docPng, "--structured"], { encoding: "utf8" }));
    assert.equal(ocrOut.ok, true);
    assert.match(ocrOut.pages[0].text, /Quarterly Hardware Report/u);

    // Scan PDF with --auto-deskew + barcodes + structuredText
    const manifestPath = join(workDir, "manifest.json");
    const pdfOutPath = join(workDir, "out.pdf");
    const previewsDir = join(workDir, "previews");
    writeFileSync(manifestPath, JSON.stringify({
      pages: [{ source: docPng, rotation: 0, crop: { top: 0, right: 0, bottom: 0, left: 0 }, autoDeskew: true }],
    }));
    const scanStdout = execFileSync(helperPath, [
      "--scan-pdf", manifestPath, "--output", pdfOutPath, "--previews", previewsDir, "--auto-deskew",
    ], { encoding: "utf8" }).trim().split("\n").at(-1)!;
    const scanOut = JSON.parse(scanStdout);
    assert.equal(scanOut.ok, true);
    assert.ok(existsSync(pdfOutPath));
    assert.ok(scanOut.pages[0].barcodes.some((b: { payload: string }) => b.payload === "https://orvlet.local/qr-ok"));

    // Video frames with VideoToolbox hardware decode
    const framesDir = join(workDir, "frames");
    execFileSync("mkdir", ["-p", framesDir]);
    const vfOut = JSON.parse(execFileSync(helperPath, ["--video-frames", videoMov, "--output-dir", framesDir, "--max-frames", "2"], { encoding: "utf8" }));
    assert.equal(vfOut.ok, true);
    assert.ok(vfOut.frames.length >= 1);
    assert.ok(existsSync(vfOut.frames[0].path));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
