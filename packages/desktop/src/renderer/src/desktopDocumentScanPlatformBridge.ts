// The renderer's document scan bindings (specs/document-scan-pdf.md), spread into the desktop platform.
import type { DocumentScanCameraCaptureRequest, IPlatformService } from "@orvlet/shared";

type DesktopDocumentScanPlatformBridge = Pick<
  IPlatformService,
  | "listDocumentScanCameras"
  | "captureDocumentScanCamera"
  | "chooseDocumentScanImages"
  | "runDocumentScan"
  | "cancelDocumentScan"
  | "saveDocumentScan"
  | "discardDocumentScan"
  | "onDocumentScanProgress"
>;

export const desktopDocumentScanPlatformBridge: DesktopDocumentScanPlatformBridge = {
  get listDocumentScanCameras() {
    return window.orvlet.listDocumentScanCameras ? () => window.orvlet.listDocumentScanCameras() : undefined;
  },
  get captureDocumentScanCamera() {
    return window.orvlet.captureDocumentScanCamera
      ? (request: DocumentScanCameraCaptureRequest) => window.orvlet.captureDocumentScanCamera(request)
      : undefined;
  },
  chooseDocumentScanImages: (request) => window.orvlet.chooseDocumentScanImages(request),
  runDocumentScan: (request) => window.orvlet.runDocumentScan(request),
  cancelDocumentScan: (jobId) => window.orvlet.cancelDocumentScan(jobId),
  saveDocumentScan: (resultId) => window.orvlet.saveDocumentScan(resultId),
  discardDocumentScan: (request) => window.orvlet.discardDocumentScan(request),
  onDocumentScanProgress: (callback) => window.orvlet.onDocumentScanProgress(callback),
};
