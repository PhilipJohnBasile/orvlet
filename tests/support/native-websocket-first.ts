// Loads Node's built-in WebSocket (and its event classes) before a test installs JSDOM's globals.
// Node creates WebSocket lazily on first access, and its socket builds `open`/`close`/`error`
// events from `globalThis.Event` at dispatch time; with JSDOM's Event installed globally, Node's
// EventTarget rejects them. Import this module before `packages/ui/test/domGlobals.ts`, then call
// `restoreNativeEvents()` after it in tests that use both (JSDOM's own window keeps its classes).
const native = {
  Event: globalThis.Event,
  EventTarget: globalThis.EventTarget,
  MessageEvent: globalThis.MessageEvent,
  WebSocket: globalThis.WebSocket,
};

export function restoreNativeEvents(): void {
  Object.assign(globalThis, native);
}
