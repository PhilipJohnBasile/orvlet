// Test-only: lets a UI test import a component tree that imports image assets (png, svg, …) under
// node's test runner, which has no bundler. The images load as an empty string; nothing else changes.
// Use: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --import ./packages/ui/test/assetStubLoader.mjs --test <file>
import { register } from "node:module";

register(
  `data:text/javascript,${encodeURIComponent(`
export async function load(url, context, nextLoad) {
  if (/\\.(png|jpe?g|webp|gif|svg|ico)(\\?.*)?$/u.test(url)) {
    return { format: "module", source: 'export default "";', shortCircuit: true };
  }
  return nextLoad(url, context);
}
`)}`,
  import.meta.url,
);
