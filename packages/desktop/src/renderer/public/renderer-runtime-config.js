// Classic script that runs before the renderer's module bundle.
// Zod probes `new Function("")` to decide whether it may compile fast object parsers. Under the
// renderer Content Security Policy (no 'unsafe-eval') the probe always fails, but the blocked attempt is
// still reported as a CSP violation. Telling Zod up front that code generation is off skips the probe;
// parsing behavior is unchanged. See "Renderer security" in specs/standalone-desktop.md.
globalThis.__zod_globalConfig = Object.assign(globalThis.__zod_globalConfig || {}, { jitless: true });
