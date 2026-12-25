// Orvlet in-repo replacement for the boolbase package (specs/release-provenance-sbom.md, "In-repo
// replacements"). css-select compares these functions by identity, so this module must stay a
// single CommonJS module object exporting exactly one instance of each.
"use strict";

function trueFunc() {
  return true;
}

function falseFunc() {
  return false;
}

module.exports = { trueFunc, falseFunc };
