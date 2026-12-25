// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// React hook staging a non-blocking send while composer attachments finish uploading.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  evaluatePendingUploadSend,
  type PendingUploadSendRequest,
  type UploadAttachmentStatusLike,
} from "./pendingUploadSend.js";

export function usePendingUploadSend(options: {
  attachments: readonly UploadAttachmentStatusLike[];
  scopeKey: string;
  onDispatchReady: (request: PendingUploadSendRequest) => void;
  onUploadFailure?: (message: string) => void;
}) {
  const [pendingSend, setPendingSend] = useState<PendingUploadSendRequest | null>(null);
  const [failureError, setFailureError] = useState<string | null>(null);
  const dispatchedStagedIdRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const callbacksRef = useRef({
    onDispatchReady: options.onDispatchReady,
    onUploadFailure: options.onUploadFailure,
  });
  callbacksRef.current = {
    onDispatchReady: options.onDispatchReady,
    onUploadFailure: options.onUploadFailure,
  };

  useEffect(() => {
    setPendingSend(null);
    setFailureError(null);
    dispatchedStagedIdRef.current = null;
  }, [options.scopeKey]);

  const evaluation = useMemo(
    () => (pendingSend ? evaluatePendingUploadSend(pendingSend, options.attachments) : null),
    [options.attachments, pendingSend],
  );

  useEffect(() => {
    if (!pendingSend || !evaluation) return;
    if (evaluation.status === "ready") {
      if (dispatchedStagedIdRef.current === pendingSend.stagedId) return;
      dispatchedStagedIdRef.current = pendingSend.stagedId;
      const readyRequest = pendingSend;
      setPendingSend(null);
      setFailureError(null);
      callbacksRef.current.onDispatchReady(readyRequest);
      return;
    }
    if (evaluation.status === "failed") {
      setPendingSend(null);
      setFailureError(evaluation.message);
      callbacksRef.current.onUploadFailure?.(evaluation.message);
    }
  }, [evaluation, pendingSend]);

  const stageSend = useCallback(
    (input: Omit<PendingUploadSendRequest, "stagedId" | "stagedAt">): PendingUploadSendRequest => {
      const request: PendingUploadSendRequest = {
        ...input,
        stagedId: `pending-upload-send:${++seqRef.current}`,
        stagedAt: Date.now(),
      };
      setFailureError(null);
      setPendingSend(request);
      return request;
    },
    [],
  );

  const cancelPendingSend = useCallback(() => {
    setPendingSend(null);
    setFailureError(null);
  }, []);

  const clearFailureError = useCallback(() => {
    setFailureError(null);
  }, []);

  return {
    pendingSend,
    evaluation,
    isWaitingForUploads: pendingSend !== null,
    remainingUploadCount: evaluation?.status === "waiting" ? evaluation.remainingCount : 0,
    failureError,
    stageSend,
    cancelPendingSend,
    clearFailureError,
  };
}
