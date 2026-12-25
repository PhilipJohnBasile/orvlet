// Row 1946: the skeleton reserves a measured card height; the last card of the same type in this
// window wins, then the measured constant for the type, then the last card of any type, then a
// generic card height.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AnswerCardRefusalFallback, AnswerCardSkeleton, reservedSkeletonHeight } from "../src/visualization/AnswerCardSkeleton.js";
import { clearAnswerCardHeightsForTests, recordAnswerCardHeight } from "../src/visualization/answerCardHeights.js";

test("measured constants and the generic default reserve space for every type", () => {
  clearAnswerCardHeightsForTests();
  assert.equal(reservedSkeletonHeight("calculator"), 454);
  assert.equal(reservedSkeletonHeight("table"), 300);
  assert.equal(reservedSkeletonHeight("form"), 240);
  assert.equal(reservedSkeletonHeight(null), undefined);
  assert.match(renderToStaticMarkup(<AnswerCardSkeleton hint={{ type: "calculator", title: "Split dinner" }} />), /min-height:454px/u);
  assert.match(renderToStaticMarkup(<AnswerCardSkeleton hint={{ type: "form", title: null }} />), /min-height:240px/u);
});

test("the last finished card of a type sizes the next skeleton and its refusal fallback", () => {
  clearAnswerCardHeightsForTests();
  recordAnswerCardHeight("table", 263.4);
  assert.equal(reservedSkeletonHeight("table"), 263);
  assert.match(renderToStaticMarkup(<AnswerCardSkeleton hint={{ type: "table", title: "Prices" }} />), /min-height:263px/u);
  assert.match(
    renderToStaticMarkup(<AnswerCardRefusalFallback errors={["Line 1 is not valid."]} reservedHeight={263} />),
    /min-height:263px/u,
  );
  clearAnswerCardHeightsForTests();
  assert.equal(reservedSkeletonHeight("table"), 300);
});

test("a type never seen before uses the last card of any type", () => {
  clearAnswerCardHeightsForTests();
  recordAnswerCardHeight("steps", 300);
  assert.equal(reservedSkeletonHeight("form"), 300);
  clearAnswerCardHeightsForTests();
  assert.equal(reservedSkeletonHeight("form"), 240);
});
