// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// User browser extension context-menu page share intake (specs/browser-extension-page-share.md).
// Receives user-triggered shares from Main (`onUserBrowserShare`) and opens an unsent draft prompt
// in the focused window; never auto-sends.

import { useEffect, useRef } from "react";
import type { IPlatformService } from "@orvlet/shared";
import type { UserBrowserShare } from "@orvlet/shared/browser-use/user-chrome";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import { shareDraft } from "@/mentions/userBrowserMentions.js";

/** Builds a new-task draft request from a browser share. Always leaves the draft unsent. */
export function buildUserBrowserShareTaskRequest(share: UserBrowserShare): CreateTaskRequest {
  return {
    initialPrompt: shareDraft(share),
  };
}

export function useUserBrowserShareIntake(input: {
  platform: IPlatformService;
  enabled: boolean;
  startNewTask: (source: string, request: CreateTaskRequest) => void;
}): void {
  const { platform, enabled } = input;
  const active = enabled && !isTaskWindow();
  const latestRef = useRef(input);
  latestRef.current = input;

  useEffect(() => {
    if (!active || !platform.onUserBrowserShare) return;
    return platform.onUserBrowserShare((share) => {
      latestRef.current.startNewTask("user-browser-share", buildUserBrowserShareTaskRequest(share));
    });
  }, [active, platform]);
}
