// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The Main log's line format (specs/standalone-desktop.md, "Main log"): one record per line with fixed
// bracketed fields, `[timestamp] [level] [pid:N] [source] message`, message text on one line.
export type MainLogLevel = "debug" | "info" | "warn" | "error";

export interface MainLogRecord {
  timestamp: string;
  level: MainLogLevel;
  pid: number;
  source: string;
  message: string;
}

export function formatMainLogLine(record: MainLogRecord): string {
  const message = record.message.replace(/\r?\n/gu, "\\n");
  return `[${record.timestamp}] [${record.level}] [pid:${record.pid}] [${record.source}] ${message}\n`;
}

const LINE = /^\[([^\]]+)\] \[(debug|info|warn|error)\] \[pid:(\d+)\] \[([^\]]+)\] (.*)$/u;

export function parseMainLogLine(line: string): MainLogRecord | null {
  const match = LINE.exec(line.replace(/\r?\n$/u, ""));
  if (!match) return null;
  return { timestamp: match[1]!, level: match[2] as MainLogLevel, pid: Number(match[3]), source: match[4]!, message: match[5]!.replace(/\\n/gu, "\n") };
}
