/**
 * Editable motion documents (specs/editable-motion.md). Pure: no I/O, no clock, no randomness.
 * The implementation is split by concern; this module is the public entry.
 */
export * from "./motionDocument.js";
export * from "./motionFrame.js";
export * from "./motionOperations.js";
export * from "./motionSnapshot.js";
export * from "./motionPlayback.js";
export * from "./motionResults.js";
export * from "./motionOutline.js";
