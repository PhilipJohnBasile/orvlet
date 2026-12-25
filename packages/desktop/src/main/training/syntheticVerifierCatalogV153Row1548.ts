import { createHash } from "node:crypto";
import type { SyntheticTrainingVerifierId } from "@orvlet/shared/train-and-export";

/**
 * The fixed catalog of approved synthetic-data verifiers (row 1548): the harness source, the
 * toolchain command, the known-good/known-bad controls and, for execute verifiers, the sandbox
 * confinement probe. Nothing here is user-supplied.
 */

export const HARNESS_VERSION = 1;
export const OUTPUT_LIMIT_BYTES = 64 * 1024;
export const DEFAULT_TIMEOUT_MS = 10_000;

const PYTHON_HARNESS = [
  "import sys, json",
  "src = sys.stdin.buffer.read().decode('utf-8')",
  "try:",
  "    compile(src, '<sample>', 'exec', dont_inherit=True)",
  "    r = {'orvletVerifier': 1, 'ok': True}",
  "except (SyntaxError, ValueError) as e:",
  "    r = {'orvletVerifier': 1, 'ok': False, 'diagnostic': type(e).__name__ + ': ' + str(e)}",
  "r['version'] = 'Python ' + sys.version.split()[0]",
  "sys.stdout.write(json.dumps(r) + '\\n')",
].join("\n");

const JAVASCRIPT_HARNESS = [
  "const vm = require('node:vm');",
  "const chunks = [];",
  "process.stdin.on('data', (chunk) => chunks.push(chunk));",
  "process.stdin.on('end', () => {",
  "  const src = Buffer.concat(chunks).toString('utf8');",
  "  let r;",
  "  try { new vm.Script(src, { filename: 'sample.js' }); r = { orvletVerifier: 1, ok: true }; }",
  "  catch (e) { if (!e || e.name !== 'SyntaxError') throw e; r = { orvletVerifier: 1, ok: false, diagnostic: 'SyntaxError: ' + e.message }; }",
  "  r.version = 'Node.js ' + process.version;",
  "  process.stdout.write(JSON.stringify(r) + '\\n');",
  "});",
].join("\n");

export interface VerifierDefinition {
  readonly command: "python3" | "node";
  readonly args: readonly string[];
  readonly harness: string;
  readonly positiveControl: string;
  readonly negativeControl: string;
  /** Present for executing verifiers: the interpreter arguments that run the stdin program. */
  readonly execute?: {
    readonly args: readonly string[];
    /** Prints `denied` when the write to the given absolute path fails, `written` when it succeeds. */
    readonly probe: (path: string) => string;
  };
}

export const VERIFIERS: Record<SyntheticTrainingVerifierId, VerifierDefinition> = {
  "python-syntax": {
    command: "python3",
    // -I isolates from user site packages and environment variables; -S skips site; -B writes no bytecode.
    args: ["-I", "-S", "-B", "-c", PYTHON_HARNESS],
    harness: PYTHON_HARNESS,
    positiveControl: "def add(a, b):\n    return a + b\n",
    negativeControl: "def add(a, b)\n    return a + b\n",
  },
  "javascript-syntax": {
    command: "node",
    args: ["-e", JAVASCRIPT_HARNESS],
    harness: JAVASCRIPT_HARNESS,
    positiveControl: "function add(a, b) { return a + b; }\n",
    negativeControl: "function add(a, b) { return a + ; }\n",
  },
  "python-execute": {
    command: "python3",
    args: ["-I", "-S", "-B", "-"],
    harness: "python3 -I -S -B - (sample on stdin)",
    positiveControl: "print(sum([1, 2, 3]))\n",
    negativeControl: "raise RuntimeError('negative control')\n",
    execute: {
      args: ["-I", "-S", "-B", "-"],
      probe: (path) => `try:\n    open(${JSON.stringify(path)}, 'w').write('x')\n    print('written')\nexcept OSError:\n    print('denied')\n`,
    },
  },
  "javascript-execute": {
    command: "node",
    args: ["-"],
    harness: "node - (sample on stdin)",
    positiveControl: "console.log([1, 2, 3].reduce((a, b) => a + b, 0));\n",
    negativeControl: "throw new Error('negative control');\n",
    execute: {
      args: ["-"],
      probe: (path) => `try { require('node:fs').writeFileSync(${JSON.stringify(path)}, 'x'); console.log('written'); } catch (e) { console.log('denied'); }\n`,
    },
  },
};

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const syntheticVerifierHarnessSHA256 = (id: SyntheticTrainingVerifierId) => {
  const definition = VERIFIERS[id];
  if (!definition.execute) return sha256(`${HARNESS_VERSION}\n${definition.args.join("\0")}`);
  // Executing verifiers bind their fixed controls and sandbox policy into the harness digest.
  return sha256(["execute", HARNESS_VERSION, definition.args.join("\0"), definition.positiveControl, definition.negativeControl, definition.execute.probe("<probe>"), "read-only", "network-off"].join("\n"));
};

