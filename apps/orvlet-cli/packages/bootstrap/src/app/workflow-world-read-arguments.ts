import { WORLD_READ_CAPS, WorkflowError, type WorldReadOp } from "@orvlet/dynamic-workflow";

/**
 * `world.run` The real form:`[cmd: string, args?: string[], opts?: { timeoutMs?: number }]`.
 * and {@link worldReadStringArgs} The same discipline (a loud failure, never pushing), but the form (groups) + The option bag)
 * Beyond string A series of assistant expressions, so single-lists.
 */
export function worldRunArgs(args: unknown[]): { cmd: string; argv: string[]; timeoutMs: number } {
  if (args.length < 1 || args.length > 3) {
    throw new WorkflowError(
      "DriverError",
      `world.run takes 1 to 3 arguments (cmd, args?, opts?), got ${args.length}.`,
    );
  }
  const cmd = requireStringArg("run", args[0], "cmd", 0);

  const rawArgv = args[1];
  let argv: string[] = [];
  if (rawArgv !== undefined) {
    if (!Array.isArray(rawArgv)) {
      throw new WorkflowError(
        "DriverError",
        `world.run: argument 2 (args) must be an array of strings, got ${describeArg(rawArgv)}.`,
      );
    }
    argv = rawArgv.map((item, index) => {
      if (typeof item !== "string") {
        throw new WorkflowError(
          "DriverError",
          `world.run: args[${index}] must be a string, got ${describeArg(item)}. Stringify values.`,
        );
      }
      return item;
    });
  }

  const rawOpts = args[2];
  let timeoutMs: number = WORLD_READ_CAPS.runDefaultTimeoutMs;
  if (rawOpts !== undefined) {
    if (typeof rawOpts !== "object" || rawOpts === null || Array.isArray(rawOpts)) {
      throw new WorkflowError(
        "DriverError",
        `world.run: arg 3 (opts) must be an options object or omitted, got ${describeArg(rawOpts)}.`,
      );
    }
    const rawTimeout = (rawOpts as { timeoutMs?: unknown }).timeoutMs;
    if (rawTimeout !== undefined) {
      if (typeof rawTimeout !== "number" || !Number.isInteger(rawTimeout) || rawTimeout < 1) {
        throw new WorkflowError(
          "DriverError",
          `world.run: opts.timeoutMs must be an integer >= 1, got ${describeArg(rawTimeout)}.`,
        );
      }
      // Intentless, no-limit curling: Design for a real long run test; cancel It is the final control.
      timeoutMs = rawTimeout;
    }
  }

  return { argv, cmd, timeoutMs };
}

// ——————————————————————————————— Pure helpers ———————————————————————————————

/**
 * from world-read Located in the parameter group `names` The described**must fill string The real**, The form does not match, it is structured
 * `DriverError`(node Class Failure, Screenplay `catch`). The number is `names.length` Exact test: Multiple transmission is only possible
 * from link error — facade the type of signature in the compilation period stops the excess of the signature, so the operating period appears is lowering /
 * The line protocol comes out of the rope, silent ignorance is equal to putting a positionable bug It is an unknown reading.
 *
 * Why not to go to school: Boundary A of `args: unknown[]` is**As it was revealed**The scripture is true, this side is the first
 * It is the only one who knows each op The number of places.
 * `String(args[0])` sets `undefined` Become a path `"undefined"`, Reported ENOENT Not to return to the real mistake.
 *
 * With a lot of choice op (`files.grep(pattern, glob?)`, `git.diff(base?, path?)`)Going is allowing the back
 * Lack of variants {@link worldReadOptionalStringArgs}; Connecting in these two functions is not a call point.
 */
export function worldReadStringArgs(op: WorldReadOp, args: unknown[], names: readonly string[]): string[] {
  if (args.length !== names.length) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op} takes ${names.length} arguments (${names.join(", ")}), got ${args.length}.`,
    );
  }
  return names.map((name, index) => requireStringArg(op, args[index], name, index));
}

/**
 * {@link worldReadStringArgs} of**The back is optional**The variable:`required` It must be filled in the pre-sign,`optional` It is an optional back.
 * Return to Long `required.length + optional.length` The number of groups, the absence of the option is `undefined`.
 *
 * Three rules, all"A loud failure"The side:
 *   1. Real parameters are less than the required number, or more than the total number → Structured `DriverError`. Multi-translation still refuses, reasoning and accurate variation
 *      The same: facade The signature in the compilation period stops the excess of the signature, the operation period appears only may be lowering / Line of agreement
 *      Connection errors, silence neglecting is equal to putting a positionable bug It is an unknown reading.
 *   2. The place must be filled string.
 *   3. **the optional flag permits an explicit `undefined`**, Because it can be written in the script:`git.diff(undefined, "a.ts")`
 *      in `base?: string` under the law, lowering Packed in place, so driver I will really get one
 *      `undefined` Preview: Take it as a"The absence"It is the only reading way.
 *
 * Note lowering Yes**The back**The lack of packaging is**Less number groups**(not undefined The hole, and
 * `inputHash({op, args})` is journal key to — therefore `["TODO"]` and `["TODO", "*.ts"]` natural is two keys.
 * This function only incorporates both arrival forms into the same call form, not to be rewrite args.
 */
export function worldReadOptionalStringArgs(
  op: WorldReadOp,
  args: unknown[],
  required: readonly string[],
  optional: readonly string[],
): (string | undefined)[] {
  const max = required.length + optional.length;
  if (args.length < required.length || args.length > max) {
    const range = required.length === max ? `${max}` : `${required.length}~${max}`;
    throw new WorkflowError(
      "DriverError",
      `world-read ${op} takes ${range} arguments ` +
        `(${[...required, ...optional.map((n) => `${n}?`)].join(", ")}), got ${args.length}.`,
    );
  }
  const out: (string | undefined)[] = [];
  required.forEach((name, index) => out.push(requireStringArg(op, args[index], name, index)));
  optional.forEach((name, offset) => {
    const index = required.length + offset;
    if (index >= args.length) {
      out.push(undefined);
      return;
    }
    const value = args[index];
    if (value === undefined) {
      out.push(undefined);
      return;
    }
    out.push(requireStringArg(op, value, name, index));
  });
  return out;
}

/**
 * `git.log(count?)` of the real: 0 or 1 One, must be the correct number and not exceeding the upper limit
 * {@link WORLD_READ_CAPS.gitLogDefaultCount}.
 *
 * Over the limit**Refusing**Instead of silence to the upper limit: scripts request 500 But the item got 100 It will become in its own logic
 * One not understood"How is history so short?". A designation limit error allows the script to be modified directly.
 */
export function worldReadOptionalCount(op: WorldReadOp, args: unknown[], name: string): number {
  const max = WORLD_READ_CAPS.gitLogMaxCount;
  if (args.length > 1) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op} takes at most 1 argument (${name}?), got ${args.length}.`,
    );
  }
  const raw = args[0];
  if (raw === undefined) return WORLD_READ_CAPS.gitLogDefaultCount;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: argument '${name}' must be an integer >= 1, got ${describeArg(raw)}.`,
    );
  }
  if (raw > max) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: argument '${name}'=${raw} is over the cap of ${max}; pass at most ${max}.`,
    );
  }
  return raw;
}

/** Take one must be string The position is real, otherwise the structural refusal (no) `String(...)` and forced). */
function requireStringArg(op: WorldReadOp, value: unknown, name: string, index: number): string {
  if (typeof value !== "string") {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: arg ${index + 1} (${name}) must be a string, got ${describeArg(value)}.`,
    );
  }
  return value;
}

/**
 * The upper limit is rejected. message All with**The next step can be operated**("shortened pattern or add one glob"):
 * The limit is that the script can be re-written by their contract, one only says"Over the"The mistake is wasting it.
 */
export function capExceeded(message: string): WorkflowError {
  return new WorkflowError("WorldReadCapExceeded", message);
}

/** A brief description of the form (only for the error message, not to reflect the full content). */
function describeArg(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}
