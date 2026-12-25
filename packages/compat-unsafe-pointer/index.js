// Orvlet's in-repo replacement for the unsafe-pointer npm package
// (specs/release-provenance-sbom.md, "In-repo replacements"). The original package publishes no
// copyright/license notice, so this API-compatible module is written from scratch and owned here.
// It exposes the same four conversions the TUI's FFI path needs: address of a buffer, the same as a
// bigint, a zero-copy ArrayBuffer over external memory, and a bounded null-byte count.
"use strict";

module.exports = require("node-gyp-build")(__dirname);
