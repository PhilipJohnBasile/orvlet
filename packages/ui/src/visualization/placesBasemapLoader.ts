// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Zero-dependency basemap loader shim preserving caller context types
// (specs/macos-native-preview-and-ui-diet.md).

const NATIVE_SVG_BASEMAP = Object.freeze({ nativeSvg: true });

export function loadMapLibre(): Promise<never> {
  return Promise.resolve(NATIVE_SVG_BASEMAP as never);
}
