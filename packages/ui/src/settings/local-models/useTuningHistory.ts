// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { useCallback, useEffect, useRef, useState } from "react";
import type { OrvletEngineTuningHistoryEntry } from "@orvlet/shared/orvlet-engine-tuning";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

/** Row 2763: the adopted, rejected and rolled-back engine changes of one model. The Engine owns the file; this only reads it. */
export function useTuningHistory(model: string, refreshKey: unknown) {
  const { providerSettingsService } = useServices();
  const [history, setHistory] = useState<readonly OrvletEngineTuningHistoryEntry[]>([]);
  const mounted = useRef(true);
  const reload = useCallback(async () => {
    try {
      const view = await providerSettingsService.orvletEngineTuning({ action: "history", model });
      if (mounted.current) setHistory(view.history ?? []);
    } catch (error) {
      logger.warn("Reading the tuning history failed", error);
    }
  }, [providerSettingsService, model]);
  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => { mounted.current = false; };
  }, [reload, refreshKey]);
  return history;
}
