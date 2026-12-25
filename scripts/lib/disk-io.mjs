// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Real disk I/O for scripts/bench-agent-footprint.mts (row 2002, specs/agent-footprint-bench.md).
// `/usr/bin/time -l` block counts stay 0 on macOS because the page cache absorbs the small writes, so
// the harness reads the block-storage driver's cumulative byte counters from IOKit instead:
// `ioreg -c IOBlockStorageDriver -r -d 1` prints a `Statistics` dictionary per device with
// `Bytes (Read)` and `Bytes (Write)`. Those are physical device bytes, not cache hits, and reading
// them needs no root (unlike powermetrics or fs_usage).

/** Sums the `Bytes (Read)`/`Bytes (Write)` counters of every IOBlockStorageDriver in `ioreg` output. */
export function parseBlockStorageBytes(text) {
  let readBytes = 0;
  let writeBytes = 0;
  let devices = 0;
  // `"Statistics" = {"Operations (Write)"=0,...,"Bytes (Read)"=35140863629312,...}` on one line.
  for (const match of text.matchAll(/"Statistics"\s*=\s*\{([^}]*)\}/gu)) {
    const body = match[1];
    const read = /"Bytes \(Read\)"\s*=\s*(\d+)/u.exec(body);
    const write = /"Bytes \(Write\)"\s*=\s*(\d+)/u.exec(body);
    if (!read && !write) continue;
    devices += 1;
    readBytes += read ? Number(read[1]) : 0;
    writeBytes += write ? Number(write[1]) : 0;
  }
  return { readBytes, writeBytes, devices };
}

/** Physical bytes the machine's block devices moved between two counter snapshots (lower bound). */
export function blockStorageDelta(before, after) {
  return {
    readBytes: Math.max(0, after.readBytes - before.readBytes),
    writeBytes: Math.max(0, after.writeBytes - before.writeBytes),
    devices: after.devices,
  };
}

/** Per-second rate of the delta over the interval; 0 when the interval is not positive. */
export function blockStorageRate(delta, seconds) {
  const perSecond = (bytes) => (seconds > 0 ? bytes / seconds : 0);
  return { readBytesPerSecond: perSecond(delta.readBytes), writeBytesPerSecond: perSecond(delta.writeBytes) };
}
