// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/** Parse valid `Developer ID Application:` identities from `security find-identity -v -p codesigning` output. */
export function parseDeveloperIdIdentities(stdout) {
  const identities = [];
  for (const line of String(stdout).split("\n")) {
    const match = /^\s*\d+\)\s+([0-9A-F]{40})\s+"(Developer ID Application:[^"]+)"/u.exec(line);
    if (match) identities.push({ sha1: match[1], name: match[2] });
  }
  return identities;
}
