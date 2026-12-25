import { mkdirSync } from "node:fs";
import { takeCoverage } from "node:v8";

export function flushHostE2ECoverage(onError?: (error: unknown) => void): boolean {
  if (process.env.ORVLET_E2E_COVERAGE !== "1" || !process.env.NODE_V8_COVERAGE?.trim()) {
    return false;
  }
  try {
    mkdirSync(process.env.NODE_V8_COVERAGE, { recursive: true });
    // host The withdrawal main No warranty in the event of moderation, abnormal or compulsory recycling Node Automatic writing;
    // After the resource release is completed flush, Ensure this process isolate of V8 counter to fall.
    takeCoverage();
    return true;
  } catch (error) {
    onError?.(error);
    return false;
  }
}
