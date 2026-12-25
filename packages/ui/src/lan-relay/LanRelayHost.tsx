// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The window's side of the LAN member relay (specs/lan-member-relay.md, "Ownership and event order").
// It mirrors Main's state and hands every relayed member request to the window's own Local Host
// owner (the guardian link or the lesson service), then reports that owner's answer unchanged. It
// decides nothing itself.
import { useEffect, useRef } from "react";
import type { LanMemberAnswer, LanRelayRequest } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { useLanRelayStore } from "@/lan-relay/lanRelayStore.js";

export function LanRelayHost() {
  const platform = useOptionalPlatform();
  const services = useOptionalBaseWorkspaceServices();
  const latest = useRef(services);
  latest.current = services;

  useEffect(() => {
    if (!platform?.getLanRelayState || !platform.onLanRelayStateChanged) return;
    let live = true;
    void platform.getLanRelayState().then((state) => {
      if (live) useLanRelayStore.getState().setState(state);
    });
    const off = platform.onLanRelayStateChanged((state) => useLanRelayStore.getState().setState(state));
    return () => {
      live = false;
      off();
    };
  }, [platform]);

  useEffect(() => {
    if (!platform?.onLanRelayRequest || !platform.reportLanRelayResult) return;
    const report = platform.reportLanRelayResult;
    return platform.onLanRelayRequest((request: LanRelayRequest) => {
      void (async () => {
        const owner = request.feature === "guardian" ? latest.current?.guardianService : latest.current?.lessonService;
        let answer: LanMemberAnswer;
        try {
          answer = owner
            ? await owner.handleMember({
                memberRef: request.memberRef,
                memberName: request.memberName,
                route: request.route,
                method: request.method,
                query: request.query,
                ...(request.body !== undefined ? { body: request.body } : {}),
              })
            : { status: 503, body: { error: "This window cannot answer right now." } };
        } catch {
          logger.warn(`[lan-relay:${request.feature}] a member request failed in the Local Host`);
          answer = { status: 500, body: { error: "Something went wrong on the other Mac." } };
        }
        report({
          requestId: request.requestId,
          status: answer.status,
          body: answer.body,
          ...(answer.notify?.length ? { notify: answer.notify } : {}),
          ...(answer.revoke?.length ? { revoke: answer.revoke } : {}),
        });
        useLanRelayStore.getState().bump(request.feature);
      })();
    });
  }, [platform]);
  return null;
}
