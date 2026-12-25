// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
"use strict";
const React = require("react");
const {
  zeroRightClassName,
  fullWidthClassName,
  noScrollbarsClassName,
  removedBarSizeVariable,
  lockAttribute,
} = require("./constants.cjs");

const zeroGap = { left: 0, top: 0, right: 0, gap: 0 };

function parsePx(value) {
  const n = Number.parseInt(value || "", 10);
  return Number.isNaN(n) ? 0 : n;
}

function getGapWidth(gapMode = "margin") {
  if (typeof window === "undefined" || typeof document === "undefined" || !document.body) {
    return zeroGap;
  }
  const style = window.getComputedStyle(document.body);
  const left = parsePx(style[gapMode === "padding" ? "paddingLeft" : "marginLeft"]);
  const top = parsePx(style[gapMode === "padding" ? "paddingTop" : "marginTop"]);
  const right = parsePx(style[gapMode === "padding" ? "paddingRight" : "marginRight"]);
  const gap = Math.max(0, window.innerWidth - document.documentElement.clientWidth);
  return { left, top, right, gap };
}

let styleRefCount = 0;
let styleNode = null;

function buildLockCss(gap, noImportant, gapMode) {
  const imp = noImportant ? "" : " !important";
  const rightProp = gapMode === "padding" ? "padding-right" : "margin-right";
  const totalRight = gap.right + gap.gap;
  return [
    `body[${lockAttribute}] {`,
    `  overflow: hidden${imp};`,
    `  overscroll-behavior: contain${imp};`,
    `  ${removedBarSizeVariable}: ${gap.gap}px;`,
    gap.gap > 0 ? `  ${rightProp}: ${totalRight}px${imp};` : "",
    `}`,
    `.${noScrollbarsClassName} { overflow: hidden${imp}; overscroll-behavior: contain${imp}; }`,
    `.${zeroRightClassName} { right: ${gap.gap}px${imp}; }`,
    `.${fullWidthClassName} { margin-right: ${gap.gap}px${imp}; }`,
  ]
    .filter(Boolean)
    .join("\n");
}

function useLockAttribute() {
  React.useEffect(() => {
    if (typeof document === "undefined" || !document.body) return;
    const prev = Number.parseInt(document.body.getAttribute(lockAttribute) || "0", 10) || 0;
    document.body.setAttribute(lockAttribute, String(prev + 1));
    return () => {
      const current = Number.parseInt(document.body.getAttribute(lockAttribute) || "0", 10) || 0;
      if (current <= 1) document.body.removeAttribute(lockAttribute);
      else document.body.setAttribute(lockAttribute, String(current - 1));
    };
  }, []);
}

function RemoveScrollBar(props) {
  const { noImportant = false, gapMode = "margin" } = props || {};
  useLockAttribute();
  React.useEffect(() => {
    if (typeof document === "undefined" || !document.head) return;
    styleRefCount += 1;
    if (!styleNode) {
      styleNode = document.createElement("style");
      styleNode.setAttribute("data-orvlet-scroll-lock", "1");
      document.head.appendChild(styleNode);
    }
    styleNode.textContent = buildLockCss(getGapWidth(gapMode), noImportant, gapMode);
    return () => {
      styleRefCount = Math.max(0, styleRefCount - 1);
      if (styleRefCount === 0 && styleNode) {
        styleNode.remove();
        styleNode = null;
      }
    };
  }, [noImportant, gapMode]);
  return null;
}

module.exports = {
  RemoveScrollBar,
  zeroRightClassName,
  fullWidthClassName,
  noScrollbarsClassName,
  removedBarSizeVariable,
  lockAttribute,
  useLockAttribute,
  zeroGap,
  getGapWidth,
};
