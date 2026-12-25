// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The engine status fields a benchmark receipt keeps (row 1328): the effective prefill chunk
// after cache-line/tile alignment, beside the peak memory the run already reported. The engine
// status `model.prefillChunk` is the step the loaded engine really used, not the requested one.
export function benchEngineStatus(status) {
  const model = status?.model;
  return {
    prefillChunk: model?.prefillChunk,
    mlxPeakBytes: status?.memory?.mlxPeakBytes,
    processFootprintBytes: status?.memory?.processFootprintBytes,
    contextTokens: model?.contextTokens,
  };
}
