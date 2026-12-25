// by each bundler through define Injection and avoid operation JSON import The transition bundler The compatibility problem.
// Non-building environment (such as e2e tested mocha)down define There is no existence,
// using typeof check + fallback avoid ReferenceError.
declare const __ORVLET_VERSION__: string;
declare const __ORVLET_COMMIT__: string;
declare const __ORVLET_BUILD_TIME__: string;

export const ORVLET_VERSION: string =
  typeof __ORVLET_VERSION__ !== "undefined" ? __ORVLET_VERSION__ : "0.0.0-dev";
export const ORVLET_COMMIT: string =
  typeof __ORVLET_COMMIT__ !== "undefined" ? __ORVLET_COMMIT__ : "unknown";
export const ORVLET_BUILD_TIME: string =
  typeof __ORVLET_BUILD_TIME__ !== "undefined" ? __ORVLET_BUILD_TIME__ : "unknown";
