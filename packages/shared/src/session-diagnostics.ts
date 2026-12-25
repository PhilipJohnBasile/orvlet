/**
 * `/context` and `/doctor` (specs/context-and-doctor.md): the report logic both the desktop app
 * and the CLI use. Everything here is pure; each surface supplies its own facts through ports, and
 * nothing is sent anywhere.
 */
export * from "./session-context-report.js";
export * from "./session-doctor.js";
export * from "./session-doctor-format.js";
