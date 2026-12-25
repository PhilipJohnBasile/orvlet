/**
 * `report` The maximum constitutes.
 *
 * and `world-read-caps.ts` Divided into two modules, because of the two**Execution is different**: world-read The upper limit
 * driver only it can (only it can) "not produced" — let ripgrep in 2000 to stop the article), report the upper limit **the engine core**
 * and execute ( report but driver, It falls in the core journal The same module will make the reader think they are
 * The same side is compulsory; the numbers are contractual and the two are the same.
 *
 * The striking strategy is**The whole failure run**(`ReportCapExceeded`), Not like world-read So reject the nodes.
 * This is not a serious judgment**Refusing to pass**The facts:`report` return `void`, The script has no place `catch`.
 * And just because the scriptwriter cannot write the path of recovery, the two numbers must be widespread to a logical script that will never touch.
 */

/** The per-run report item cap and byte cap. The numbers are contractual (see top of this module). */
export const REPORT_CAPS = {
  /** The maximum number of `report` calls within a run. */
  maxItemsPerRun: 256,
  /** The maximum number of bytes per item after serialization. */
  maxItemSerializedBytes: 32 * 1024,
} as const;
