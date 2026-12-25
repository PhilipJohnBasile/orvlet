// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export function parseComposerDroppedText(dataTransferText: string): string {
  // Keep whitespace used for source formatting and strip non-printing control bytes.
  return dataTransferText.replace(/\r\n?/gu, "\n").replace(
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu,
    "",
  );
}

export function normalizeMultiSelectAnswer(
  selected: readonly string[],
  allowEmpty: boolean,
): string[] | null {
  return selected.length || allowEmpty ? [...new Set(selected)] : null;
}

export function formatScreenReaderStatusNarration({
  additions,
  deletions,
  cpuPercent,
  label,
}: {
  additions?: number;
  deletions?: number;
  cpuPercent?: number;
  label?: string;
}): string {
  return [
    label,
    additions === undefined ? null : `${additions} ${additions === 1 ? "addition" : "additions"}`,
    deletions === undefined ? null : `${deletions} ${deletions === 1 ? "deletion" : "deletions"}`,
    cpuPercent === undefined ? null : `${cpuPercent} percent CPU`,
  ].filter(Boolean).join(", ");
}

export function preserveInsightCalloutLineBreaks(text: string): string {
  return text.replace(/\r\n?/gu, "\n");
}
