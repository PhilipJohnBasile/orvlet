// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The current text of one mockup file (specs/mockup-preview.md): read when the card mounts and again every
// two seconds while the window is visible, so a card always shows what the file holds now. A file that
// disappears or cannot be read leaves the last loaded text under a "Couldn't refresh" state.
import { useEffect, useRef, useState } from "react";
import type { IFileService } from "@orvlet/services";
import { logger } from "@/logger.js";

export const MOCKUP_REFRESH_MS = 2_000;

export interface MockupFileState {
  text: string | null;
  /** Set when the latest read failed; the previous text, if any, is still in `text`. */
  error: string | null;
  loaded: boolean;
}

export function useMockupFile(fileService: Pick<IFileService, "readTextFile"> | null | undefined, path: string | null): MockupFileState {
  const [state, setState] = useState<MockupFileState>({ text: null, error: null, loaded: false });
  // The service object may be a new reference on every render; only a different file restarts the reading.
  const serviceRef = useRef(fileService);
  serviceRef.current = fileService;
  const hasService = Boolean(fileService);
  useEffect(() => {
    setState({ text: null, error: null, loaded: false });
    if (!hasService || !path) return;
    let active = true;
    const read = () => {
      const fileService = serviceRef.current;
      if (!fileService) return;
      fileService.readTextFile({ path }).then(
        (slice) => {
          if (!active) return;
          if (slice.isBinary) return setState((current) => ({ ...current, error: "The file is not text.", loaded: true }));
          setState((current) => (current.text === slice.content && current.error === null && current.loaded ? current : { text: slice.content, error: null, loaded: true }));
        },
        (error: unknown) => {
          if (!active) return;
          logger.debug("[mockup-preview] reading the mockup failed", { error: error instanceof Error ? error.message : String(error) });
          setState((current) => ({ ...current, error: error instanceof Error ? error.message : "The file could not be read.", loaded: true }));
        },
      );
    };
    read();
    const timer = setInterval(read, MOCKUP_REFRESH_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [hasService, path]);
  return state;
}
