import type { ProfilerOnRenderCallback } from "react";

/** The active collector's callback; stub components report through it. */
export const profilerSink: { onRender: ProfilerOnRenderCallback } = { onRender: () => {} };

/** Row ids of every TurnRow function call (React re-ran the component), in call order. */
export const rowRenderLog: number[] = [];
