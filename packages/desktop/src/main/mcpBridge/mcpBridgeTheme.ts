// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Main-process MCP bridge handlers for `theme_read` and `theme_set` (specs/themes.md, WS-2E).
 * Enforces live-turn gating for agent callers, native user confirmation sheets, sandboxed local
 * publishing via CustomThemeStore, and atomic rollback when the renderer fails to apply.
 */
import { COLOR_THEME_IDS } from "@orvlet/shared/color-themes";
import { checkPublishedThemeContrast, isPublishableThemeId } from "@orvlet/shared/custom-theme-css";
import {
  buildThemeGuidePayload,
  mcpBridgeError,
  type McpBridgeClientInfo,
  type McpBridgeParams,
  type McpBridgeTask,
  type McpBridgeThemeMethod,
  type McpBridgeThemeRegistryReadResult,
  type McpBridgeThemeRegistrySetResult,
} from "@orvlet/shared/mcp-bridge";
import type { CustomThemeStore, PublishThemeOutcome } from "@orvlet/services/theme/customThemeStore";
import type { McpBridgeRelay } from "./mcpBridgeRelay.js";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";

export interface McpBridgeThemeApproval {
  client: McpBridgeClientInfo;
  title: string;
  detail: string;
  confirmLabel: string;
  cancelLabel: string;
  contrastWarningCount: number;
}

export interface McpBridgeThemeDeps {
  relay: McpBridgeRelay;
  themeStore?: CustomThemeStore;
  findTask: (
    taskId: string,
    signal: AbortSignal,
  ) => Promise<{ windowId: number; task: McpBridgeTask } | undefined>;
  confirmOnce: (
    ask: (signal: AbortSignal) => Promise<boolean>,
    signal: AbortSignal,
    refusals: { declined: string; unanswered: string },
  ) => Promise<void>;
  confirmTheme?: (
    windowId: number,
    request: McpBridgeThemeApproval,
    signal: AbortSignal,
  ) => Promise<boolean>;
  log: (message: string, details?: Record<string, unknown>) => void;
}

function fail(code: Parameters<typeof mcpBridgeError>[0], message: string): never {
  throw new McpBridgeRequestError(mcpBridgeError(code, message));
}

function buildConfirmationSheet(
  client: McpBridgeClientInfo,
  params: McpBridgeParams<"theme.registrySet">,
  contrastWarnings: readonly string[],
): McpBridgeThemeApproval {
  const clientLabel = client.name.trim() || "An external app";
  const actionSummary = params.theme
    ? `Publish and apply theme "${params.theme.name}" (${params.themeId})`
    : params.themeId
      ? `Switch theme to "${params.themeId}"`
      : `Switch appearance to "${params.appearance}"`;
  const lines = [
    `${clientLabel} asked Orvlet to restyle the app.`,
    `Change: ${actionSummary}`,
  ];
  if (params.appearance) lines.push(`Appearance mode: ${params.appearance}`);
  if (params.theme?.css?.trim()) {
    lines.push(`Includes local sandboxed CSS (${Buffer.byteLength(params.theme.css, "utf8")} bytes).`);
  }
  if (params.theme?.backgroundImagePath) {
    lines.push("Includes a local background image asset.");
  }
  if (contrastWarnings.length > 0) {
    lines.push(
      `Contrast warning (${contrastWarnings.length}): ${contrastWarnings.slice(0, 3).join("; ")}`,
    );
  }
  return {
    client,
    title: "Allow theme change?",
    detail: lines.join("\n"),
    confirmLabel: "Apply Theme",
    cancelLabel: "Keep Current",
    contrastWarningCount: contrastWarnings.length,
  };
}

export async function handleThemeBridgeMethod(
  deps: McpBridgeThemeDeps,
  method: McpBridgeThemeMethod,
  rawParams: unknown,
  client: McpBridgeClientInfo,
  signal: AbortSignal,
): Promise<McpBridgeThemeRegistryReadResult | McpBridgeThemeRegistrySetResult> {
  if (method === "theme.registryRead") {
    const windows = deps.relay.windows();
    if (windows.length === 0) fail("unavailable", "No Orvlet window is open.");
    const targetWindowId = windows[0]!;
    const params = rawParams as McpBridgeParams<"theme.registryRead">;
    const outcome = await deps.relay.ask(targetWindowId, "theme.registryRead", params, signal);
    if (!outcome.ok) throw new McpBridgeRequestError(outcome.error);
    const windowState = outcome.result as Partial<McpBridgeThemeRegistryReadResult>;
    const publishedThemes = deps.themeStore ? await deps.themeStore.listPublishedThemes() : [];
    let requestedTheme: McpBridgeThemeRegistryReadResult["requestedTheme"] = undefined;
    if (params.themeId && deps.themeStore && isPublishableThemeId(params.themeId)) {
      const record = await deps.themeStore.readTheme(params.themeId);
      requestedTheme = record
        ? { id: record.id, theme: record.theme, contrastWarnings: record.contrastWarnings }
        : null;
    }
    return {
      activeThemeId: windowState.activeThemeId ?? "clean",
      ...(windowState.activePublishedThemeId
        ? { activePublishedThemeId: windowState.activePublishedThemeId }
        : {}),
      activeAppearance: windowState.activeAppearance ?? "system",
      builtinThemes: [...COLOR_THEME_IDS.filter((id) => id !== "custom")],
      publishedThemes,
      ...(params.themeId !== undefined ? { requestedTheme: requestedTheme ?? null } : {}),
      guide: buildThemeGuidePayload(),
    };
  }

  const params = rawParams as McpBridgeParams<"theme.registrySet">;
  const callerTaskId = params.callerTaskId?.trim();
  if (!callerTaskId) {
    fail(
      "refused",
      "Theme changes from an agent require a live running turn (missing callerTaskId).",
    );
  }
  const caller = await deps.findTask(callerTaskId, signal);
  if (!caller) {
    fail(
      "refused",
      "Caller task is not open in Orvlet; agent theme restyling requires a live running turn.",
    );
  }
  if (caller.task.status !== "running") {
    fail(
      "refused",
      `Theme changes from an agent require a live running turn (task is ${caller.task.status}).`,
    );
  }
  const targetWindowId = caller.windowId;
  const requireOwningWindow = () => {
    if (!deps.relay.windows().includes(targetWindowId)) {
      fail("unavailable", "The caller task's owning Orvlet window is unavailable.");
    }
  };
  requireOwningWindow();

  let resolvedTheme = params.theme;
  let resolvedBackgroundDataUrl = params.resolvedBackgroundDataUrl;
  let contrastWarnings: string[] = [];

  if (params.theme) {
    contrastWarnings = checkPublishedThemeContrast(params.theme).map((w) => w.message);
  } else if (params.themeId && !(COLOR_THEME_IDS as readonly string[]).includes(params.themeId)) {
    if (!deps.themeStore) fail("unavailable", "Published theme storage is not available.");
    const existing = await deps.themeStore.readTheme(params.themeId).catch((error) => {
      fail("invalid_params", error instanceof Error ? error.message : "Could not read theme.");
    });
    if (!existing) fail("not_found", `Published theme "${params.themeId}" was not found.`);
    resolvedTheme = existing.theme;
    resolvedBackgroundDataUrl = existing.resolvedBackgroundDataUrl;
    contrastWarnings = existing.contrastWarnings;
  }

  const confirmTheme = deps.confirmTheme;
  if (!confirmTheme) {
    fail("unavailable", "This Orvlet cannot confirm theme changes from external apps.");
  }
  await deps.confirmOnce(
    (confirmationSignal) => {
      requireOwningWindow();
      return confirmTheme(
        targetWindowId,
        buildConfirmationSheet(client, params, contrastWarnings),
        confirmationSignal,
      );
    },
    signal,
    {
      unanswered: "Nobody confirmed the theme change in Orvlet. Nothing was changed.",
      declined: "The user declined the theme change in Orvlet. Nothing was changed.",
    },
  );
  requireOwningWindow();

  let publishOutcome: PublishThemeOutcome | null = null;
  if (params.theme && params.themeId) {
    if (!deps.themeStore) fail("unavailable", "Published theme storage is not available.");
    try {
      publishOutcome = await deps.themeStore.publishTheme(params.themeId, params.theme);
      resolvedTheme = publishOutcome.theme;
      resolvedBackgroundDataUrl = publishOutcome.resolvedBackgroundDataUrl;
      contrastWarnings = publishOutcome.contrastWarnings;
    } catch (error) {
      fail("invalid_params", error instanceof Error ? error.message : "Could not publish theme.");
    }
  }

  const relayPayload: McpBridgeParams<"theme.registrySet"> = {
    ...(params.themeId ? { themeId: params.themeId } : {}),
    ...(resolvedTheme ? { theme: resolvedTheme } : {}),
    ...(params.appearance ? { appearance: params.appearance } : {}),
    ...(resolvedBackgroundDataUrl ? { resolvedBackgroundDataUrl } : {}),
  };

  const outcome = await deps.relay.ask(targetWindowId, "theme.registrySet", relayPayload, signal);
  if (!outcome.ok) {
    await publishOutcome?.revert();
    throw new McpBridgeRequestError(outcome.error);
  }

  const applied = outcome.result as Partial<McpBridgeThemeRegistrySetResult>;
  deps.log("[mcp-bridge] theme updated", {
    themeId: params.themeId ?? applied.activeThemeId,
    appearance: params.appearance ?? applied.activeAppearance,
    published: Boolean(publishOutcome),
    contrastWarnings: contrastWarnings.length,
  });

  return {
    applied: true,
    activeThemeId: applied.activeThemeId ?? params.themeId ?? "clean",
    ...(applied.activePublishedThemeId
      ? { activePublishedThemeId: applied.activePublishedThemeId }
      : {}),
    activeAppearance: applied.activeAppearance ?? params.appearance ?? "system",
    published: Boolean(publishOutcome),
    contrastWarnings,
  };
}
