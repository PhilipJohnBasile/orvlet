// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Before/after mockup card (specs/mockup-preview.md): reads the PreviewMockup call's input and result, joins
// workspace paths and builds the widget code of one mockup file. Pure.
import { MOCKUP_SCRATCH_DIR } from "@orvlet/shared/mockup-preview";

export interface MockupPreviewInput {
  title?: string;
  /** Workspace-relative path of the current design, when there is one. */
  before?: string;
  /** Workspace-relative path of the proposed design. */
  after: string;
}

function mockupPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = value.trim().replace(/\\/g, "/");
  return path.startsWith(`${MOCKUP_SCRATCH_DIR}/`) && !path.includes("..") ? path : null;
}

/** The card's input from a tool call's input; null when it is not a valid mockup request. */
export function readMockupPreviewInput(input: unknown): MockupPreviewInput | null {
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  const after = mockupPath(record["after"]);
  if (!after) return null;
  const before = record["before"] === undefined ? undefined : mockupPath(record["before"]);
  if (before === null) return null;
  const title = typeof record["title"] === "string" && record["title"].trim() ? record["title"].trim().slice(0, 120) : undefined;
  return { ...(title ? { title } : {}), ...(before ? { before } : {}), after };
}

/** `workspace/.orvlet/mockups/a.html`, with the workspace's trailing separators removed. */
export function absoluteMockupPath(workspacePath: string, rel: string): string {
  return `${workspacePath.replace(/[\\/]+$/u, "")}/${rel}`;
}

export const MOCKUP_WIDGET_HEIGHT = 380;

/** The widget code of one mockup: its file text under a title header the widget parser reads. */
export function mockupWidgetCode(label: string, html: string): string {
  return `<!-- widget height=${MOCKUP_WIDGET_HEIGHT} title="${label.replace(/["<>]/gu, "")}" -->\n${html}`;
}

/** The lines of a file as numbered source rows (a trailing newline adds no empty row). */
export function sourceRows(text: string): Array<{ line: number; text: string }> {
  const lines = text.split(/\r\n|\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines.map((value, index) => ({ line: index + 1, text: value }));
}
