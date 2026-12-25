// State of the "Scan documents to PDF" dialog (specs/document-scan-pdf.md). The dialog owns the page
// order, rotation and crop until a run; Main owns the files, the job and the assembled PDF. Nothing is
// requested from Main until the user chooses images or camera discovery.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  DOCUMENT_SCAN_MAX_PAGES,
  DOCUMENT_SCAN_NO_CROP,
  createDocumentScanId,
  documentScanInsetFromPercent,
  turnDocumentScanPage,
  type DocumentScanCameraListResult,
  type DocumentScanChosenPage,
  type DocumentScanCrop,
  type DocumentScanResultPage,
  type DocumentScanRotation,
  type IPlatformService,
} from "@orvlet/shared";

export interface DocumentScanEditablePage extends DocumentScanChosenPage {
  rotation: DocumentScanRotation;
  crop: DocumentScanCrop;
}

export interface DocumentScanAssembled {
  resultId: string;
  pdfBytes: number;
  pages: DocumentScanResultPage[];
}

export type DocumentScanPhase = "edit" | "running" | "result";

type ScanPlatform = Pick<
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

export function documentScanAvailable(platform: Partial<IPlatformService> | null | undefined): boolean {
  return Boolean(
    platform?.chooseDocumentScanImages &&
      platform.runDocumentScan &&
      platform.cancelDocumentScan &&
      platform.saveDocumentScan &&
      platform.discardDocumentScan,
  );
}

export function useDocumentScan(platform: Partial<ScanPlatform> | null | undefined) {
  const [pages, setPages] = useState<DocumentScanEditablePage[]>([]);
  const [phase, setPhase] = useState<DocumentScanPhase>("edit");
  const [progress, setProgress] = useState<{ done: number; pageCount: number } | null>(null);
  const [result, setResult] = useState<DocumentScanAssembled | null>(null);
  const [error, setError] = useState("");
  const [notices, setNotices] = useState<string[]>([]);
  const [savedName, setSavedName] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [autoDeskew, setAutoDeskew] = useState(false);
  const [cameraList, setCameraList] = useState<Extract<DocumentScanCameraListResult, { ok: true }> | null>(null);
  const [cameraId, setCameraId] = useState("");
  const intakeRef = useRef<symbol | null>(null);
  const [saving, setSaving] = useState(false);
  const jobRef = useRef<string | null>(null);
  const resultRef = useRef<string | null>(null);

  useEffect(() => {
    if (!platform?.onDocumentScanProgress) return;
    return platform.onDocumentScanProgress((event) => {
      if (event.jobId === jobRef.current) setProgress({ done: event.done, pageCount: event.pageCount });
    });
  }, [platform]);

  const dropResult = useCallback(() => {
    const resultId = resultRef.current;
    resultRef.current = null;
    setResult(null);
    if (resultId) void platform?.discardDocumentScan?.({ resultId });
  }, [platform]);

  const intake = async (action: (isCurrent: () => boolean) => Promise<void>) => {
    if (intakeRef.current || jobRef.current) return;
    const token = Symbol();
    intakeRef.current = token;
    const isCurrent = () => intakeRef.current === token;
    setChoosing(true);
    setError("");
    setNotices([]);
    try {
      await action(isCurrent);
    } catch {
      if (isCurrent()) setError("Could not add pages or access cameras.");
    } finally {
      if (isCurrent()) {
        intakeRef.current = null;
        setChoosing(false);
      }
    }
  };

  const keepPageIds = () => pages.map((page) => page.pageId);
  const addPages = (chosen: DocumentScanChosenPage[]) => {
    setPages((current) =>
      [...current, ...chosen.map((page) => ({ ...page, rotation: 0 as const, crop: DOCUMENT_SCAN_NO_CROP }))].slice(
        0,
        DOCUMENT_SCAN_MAX_PAGES,
      ),
    );
  };

  const choose = () => intake(async (isCurrent) => {
    if (!platform?.chooseDocumentScanImages) return;
    const answer = await platform.chooseDocumentScanImages({ keepPageIds: keepPageIds() });
    if (!isCurrent()) return;
    if (!answer.ok) {
      if (!("cancelled" in answer)) setError(answer.message);
      return;
    }
    addPages(answer.pages);
    setNotices(answer.refused);
  });

  const findCameras = () => intake(async (isCurrent) => {
    if (!platform?.listDocumentScanCameras) return;
    setCameraList(null);
    setCameraId("");
    const answer = await platform.listDocumentScanCameras();
    if (!isCurrent()) return;
    if (!answer.ok) {
      setError(answer.message);
      return;
    }
    setCameraList(answer);
    setCameraId(answer.cameras.find((camera) => camera.isConnected && !camera.isSuspended)?.id ?? "");
  });

  const capture = () => intake(async (isCurrent) => {
    if (!platform?.captureDocumentScanCamera || cameraList?.authorizationStatus !== "authorized" || !cameraId) return;
    const answer = await platform.captureDocumentScanCamera({ deviceId: cameraId, keepPageIds: keepPageIds() });
    if (!isCurrent()) return;
    if (!answer.ok) {
      setError(answer.message);
      return;
    }
    addPages([answer.page]);
    if (answer.lensSmudge?.detected) setNotices(["The camera detected a possible smudge on the lens."]);
  });

  const update = useCallback((index: number, change: (page: DocumentScanEditablePage) => DocumentScanEditablePage) => {
    setPages((current) => current.map((page, at) => (at === index ? change(page) : page)));
  }, []);

  const move = useCallback((index: number, direction: -1 | 1) => {
    setPages((current) => {
      const target = index + direction;
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target]!, next[index]!];
      return next;
    });
  }, []);

  const remove = useCallback((index: number) => {
    setPages((current) => current.filter((_, at) => at !== index));
  }, []);

  const rotate = useCallback(
    (index: number, direction: 1 | -1) => update(index, (page) => ({ ...page, rotation: turnDocumentScanPage(page.rotation, direction) })),
    [update],
  );

  const setCrop = useCallback(
    (index: number, side: keyof DocumentScanCrop, percent: number) =>
      update(index, (page) => ({ ...page, crop: { ...page.crop, [side]: documentScanInsetFromPercent(percent) } })),
    [update],
  );

  const create = useCallback(async () => {
    // One run at a time: a second activation before the dialog re-renders into "running" is ignored.
    if (!platform?.runDocumentScan || pages.length === 0 || jobRef.current || intakeRef.current) return;
    dropResult();
    const jobId = createDocumentScanId();
    jobRef.current = jobId;
    setPhase("running");
    setProgress({ done: 0, pageCount: pages.length });
    setError("");
    setSavedName("");
    const answer = await platform
      .runDocumentScan({ jobId, ...(autoDeskew ? { autoDeskew } : {}), pages: pages.map(({ pageId, rotation, crop }) => ({ pageId, rotation, crop })) })
      .catch(() => ({ ok: false as const, jobId, message: "Scanning failed." }));
    if (jobRef.current !== jobId) {
      // Cancelled or superseded: a late success is discarded, never shown.
      if (answer.ok) void platform.discardDocumentScan?.({ resultId: answer.resultId });
      return;
    }
    jobRef.current = null;
    setProgress(null);
    if (answer.ok) {
      resultRef.current = answer.resultId;
      setResult({ resultId: answer.resultId, pdfBytes: answer.pdfBytes, pages: answer.pages });
      setPhase("result");
      return;
    }
    setError(answer.message);
    setPhase("edit");
  }, [autoDeskew, dropResult, pages, platform]);

  const cancel = useCallback(() => {
    const jobId = jobRef.current;
    if (!jobId) return;
    jobRef.current = null;
    setProgress(null);
    setPhase("edit");
    setError("Scanning was cancelled.");
    void platform?.cancelDocumentScan?.(jobId);
  }, [platform]);

  const save = useCallback(async () => {
    const resultId = resultRef.current;
    if (!resultId || !platform?.saveDocumentScan) return;
    setSaving(true);
    try {
      const answer = await platform.saveDocumentScan(resultId);
      if (answer.ok) {
        resultRef.current = null;
        setSavedName(answer.fileName);
      } else if (!("cancelled" in answer)) {
        setError(answer.message);
      }
    } finally {
      setSaving(false);
    }
  }, [platform]);

  const backToEdit = useCallback(() => {
    dropResult();
    setSavedName("");
    setPhase("edit");
  }, [dropResult]);

  /** The dialog closed: stop a run, drop the result and let Main forget the chosen files. */
  const reset = useCallback(() => {
    const jobId = jobRef.current;
    jobRef.current = null;
    if (jobId) void platform?.cancelDocumentScan?.(jobId);
    resultRef.current = null;
    void platform?.discardDocumentScan?.({ releaseSelection: true });
    intakeRef.current = null;
    setChoosing(false);
    setCameraList(null);
    setCameraId("");
    setAutoDeskew(false);
    setPages([]);
    setPhase("edit");
    setProgress(null);
    setResult(null);
    setError("");
    setNotices([]);
    setSavedName("");
  }, [platform]);

  return {
    pages,
    phase,
    progress,
    result,
    error,
    notices,
    savedName,
    choosing,
    autoDeskew,
    setAutoDeskew,
    cameraList,
    cameraId,
    setCameraId,
    cameraAvailable: Boolean(platform?.listDocumentScanCameras && platform.captureDocumentScanCamera),
    findCameras,
    capture,
    saving,
    choose,
    move,
    remove,
    rotate,
    setCrop,
    create,
    cancel,
    save,
    backToEdit,
    reset,
  };
}

export type DocumentScanState = ReturnType<typeof useDocumentScan>;
