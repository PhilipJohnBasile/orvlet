// Local Host implementation of output styles (specs/personalization.md, "Output styles"): custom
// style files in `~/.orvlet/output-styles`, per-task choices in `~/.orvlet/output-style-selections.json`,
// the runtime-preferences answer and the live change of an open task.
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import {
  BUILT_IN_OUTPUT_STYLES,
  DEFAULT_OUTPUT_STYLE_ID,
  OUTPUT_STYLE_PROMPT_MAX_CHARS,
  outputStylePromptConfig,
  outputStyleSelectionsFileSchema,
  parseOutputStyleFile,
  resolveOutputStyle,
  withOutputStyleSelection,
  type OutputStyle,
  type OutputStyleSelectionsFile,
} from "@orvlet/shared/output-styles";
import type { IOutputStyleService, OutputStyleList, TaskOutputStyleRef } from "./outputStyles.js";

const MAX_STYLE_FILES = 100;
const MAX_FILE_BYTES = OUTPUT_STYLE_PROMPT_MAX_CHARS * 4 + 1024;

export class OutputStyleRequestError extends Error {}

export interface OutputStyleServiceOptions {
  /** `$HOME` of the Local Host; the directory and selections live under `<home>/.orvlet`. */
  homeDir?: () => string;
  readDefaultStyleId: () => Promise<string | undefined>;
  /** Tells an open task's runtime; resolves `applied: false` when it is not running. */
  applyToOpenTask?: (
    ref: TaskOutputStyleRef,
    outputStyle: { id: string; name: string; prompt: string; reminder?: string } | null,
  ) => Promise<{ applied: boolean }>;
  /**
   * The final prompt of a built-in style that the Local Host personalizes (the Study style adds the
   * learner calibration, specs/guided-study.md). Absent or undefined keeps the style's own text.
   */
  personalizePrompt?: (style: OutputStyle) => Promise<string | undefined>;
  /** Extra per-turn reminder text of a personalized built-in style (the Study style's corrections). */
  personalizeReminder?: (style: OutputStyle) => Promise<string | undefined>;
}

export type OutputStyleServiceImpl = IOutputStyleService & {
  /** The runtime-preferences answer for a session: its choice, else the default; undefined for Default. */
  resolveForSession(
    sessionId: string,
    ref?: TaskOutputStyleRef,
  ): Promise<{ id: string; name: string; prompt: string; reminder?: string } | undefined>;
  /**
   * Sends the current text of a personalized style to every task this Host started or changed with
   * it, so an open runtime's next turn uses it. Returns how many open runtimes took it.
   */
  refreshPersonalizedStyle(styleId: string): Promise<number>;
};

const MAX_TRACKED_TASKS = 500;
/** The runtime protocol limit of an output style's extra reminder text. */
const OUTPUT_STYLE_REMINDER_MAX_CHARS = 4_000;

export function createOutputStyleService(options: OutputStyleServiceOptions): OutputStyleServiceImpl {
  const home = options.homeDir ?? (() => process.env.HOME?.trim() || homedir());
  const directory = (): string => join(home(), ".orvlet", "output-styles");
  const selectionsPath = (): string => join(home(), ".orvlet", "output-style-selections.json");
  let writeQueue: Promise<unknown> = Promise.resolve();
  // Tasks whose runtime received a personalized style from this Host (insertion order is age).
  const personalizedTasks = new Map<string, TaskOutputStyleRef>();

  async function promptConfig(style: OutputStyle): Promise<{ id: string; name: string; prompt: string; reminder?: string } | undefined> {
    const config = outputStylePromptConfig(style);
    if (!config) return config;
    const prompt = options.personalizePrompt ? await options.personalizePrompt(style).catch(() => undefined) : undefined;
    const reminder = options.personalizeReminder ? await options.personalizeReminder(style).catch(() => undefined) : undefined;
    return {
      ...config,
      ...(prompt?.trim() ? { prompt } : {}),
      ...(reminder?.trim() ? { reminder: reminder.trim().slice(0, OUTPUT_STYLE_REMINDER_MAX_CHARS) } : {}),
    };
  }

  function track(ref: TaskOutputStyleRef | undefined, style: OutputStyle): void {
    if (!ref) return;
    personalizedTasks.delete(ref.taskId);
    if (style.id === DEFAULT_OUTPUT_STYLE_ID) return;
    personalizedTasks.set(ref.taskId, {
      taskId: ref.taskId,
      workspacePath: ref.workspacePath,
      ...(ref.workspaceIdentity?.trim() ? { workspaceIdentity: ref.workspaceIdentity.trim() } : {}),
    });
    while (personalizedTasks.size > MAX_TRACKED_TASKS) personalizedTasks.delete(personalizedTasks.keys().next().value!);
  }

  async function loadCustomStyles(): Promise<{ styles: OutputStyle[]; invalid: OutputStyleList["invalidFiles"] }> {
    const names = await readdir(directory()).catch(() => [] as string[]);
    const styles: OutputStyle[] = [];
    const invalid: OutputStyleList["invalidFiles"] = [];
    for (const fileName of names.filter((name) => name.toLowerCase().endsWith(".md")).sort().slice(0, MAX_STYLE_FILES)) {
      const path = join(directory(), fileName);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) continue;
      if (info.size > MAX_FILE_BYTES) {
        invalid.push({ fileName, error: `The style is longer than ${OUTPUT_STYLE_PROMPT_MAX_CHARS} characters.` });
        continue;
      }
      const parsed = parseOutputStyleFile(fileName, await readFile(path, "utf8").catch(() => ""));
      if (parsed.ok) styles.push(parsed.style);
      else invalid.push({ fileName, error: parsed.error });
    }
    return { styles, invalid };
  }

  async function readSelections(): Promise<{ file: OutputStyleSelectionsFile; error?: string }> {
    let text: string;
    try {
      text = await readFile(selectionsPath(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: { version: 1, tasks: {} } };
      return { file: { version: 1, tasks: {} }, error: "The output style selections file cannot be read." };
    }
    try {
      const parsed = outputStyleSelectionsFileSchema.safeParse(JSON.parse(text));
      return parsed.success
        ? { file: parsed.data }
        : { file: { version: 1, tasks: {} }, error: "The output style selections file is not valid." };
    } catch {
      return { file: { version: 1, tasks: {} }, error: "The output style selections file is not valid JSON." };
    }
  }

  async function defaultStyleId(custom: readonly OutputStyle[]): Promise<string> {
    const id = await options.readDefaultStyleId().catch(() => undefined);
    return resolveOutputStyle(id, custom).id;
  }

  async function effectiveStyle(taskId: string): Promise<{ own: string | null; style: OutputStyle }> {
    const [{ styles }, { file }] = await Promise.all([loadCustomStyles(), readSelections()]);
    const own = file.tasks[taskId] ?? null;
    const style = own !== null && [...BUILT_IN_OUTPUT_STYLES, ...styles].some((entry) => entry.id === own)
      ? resolveOutputStyle(own, styles)
      : resolveOutputStyle(await defaultStyleId(styles), styles);
    return { own, style };
  }

  function requireLocal(ref: TaskOutputStyleRef): void {
    if (!ref || typeof ref.taskId !== "string" || !ref.taskId.trim() || ref.taskId.length > 200) {
      throw new OutputStyleRequestError("A task is required.");
    }
    const identity = ref.workspaceIdentity?.trim();
    if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity))) {
      throw new OutputStyleRequestError("Output styles are available for local projects only.");
    }
  }

  return {
    async listOutputStyles() {
      const { styles, invalid } = await loadCustomStyles();
      return {
        styles: [...BUILT_IN_OUTPUT_STYLES, ...styles].map(({ id, name, description, source }) => ({
          id,
          name,
          description,
          source,
        })),
        invalidFiles: invalid,
        directory: directory(),
        defaultStyleId: await defaultStyleId(styles),
      };
    },

    async getTaskOutputStyle(ref) {
      requireLocal(ref);
      const { own, style } = await effectiveStyle(ref.taskId);
      return { styleId: own, effectiveStyleId: style.id };
    },

    async setTaskOutputStyle(ref) {
      requireLocal(ref);
      const { styles } = await loadCustomStyles();
      if (ref.styleId !== null && ![...BUILT_IN_OUTPUT_STYLES, ...styles].some((style) => style.id === ref.styleId)) {
        throw new OutputStyleRequestError(`There is no output style "${ref.styleId}".`);
      }
      const write = writeQueue.then(async () => {
        const current = await readSelections();
        if (current.error) throw new OutputStyleRequestError(`${current.error} Fix or remove ${selectionsPath()}.`);
        const next = withOutputStyleSelection(current.file, ref.taskId, ref.styleId ?? undefined);
        await atomicWritePrivateTextFile(selectionsPath(), `${JSON.stringify(next, null, 2)}\n`);
      });
      writeQueue = write.catch(() => undefined);
      await write;
      const { style } = await effectiveStyle(ref.taskId);
      const config = (await promptConfig(style)) ?? null;
      track(ref, style);
      const applied = options.applyToOpenTask
        ? await options.applyToOpenTask(ref, config).catch(() => ({ applied: false }))
        : { applied: false };
      return { styleId: ref.styleId, effectiveStyleId: style.id, appliedToOpenTask: applied.applied };
    },

    async resolveForSession(sessionId, ref) {
      const { style } = await effectiveStyle(sessionId);
      if (ref?.taskId === sessionId) track(ref, style);
      return style.id === DEFAULT_OUTPUT_STYLE_ID ? undefined : promptConfig(style);
    },

    async refreshPersonalizedStyle(styleId) {
      if (!options.applyToOpenTask) return 0;
      let applied = 0;
      for (const ref of [...personalizedTasks.values()]) {
        const { style } = await effectiveStyle(ref.taskId);
        if (style.id !== styleId) continue;
        const config = (await promptConfig(style)) ?? null;
        const result = await options.applyToOpenTask(ref, config).catch(() => ({ applied: false }));
        if (result.applied) applied++;
      }
      return applied;
    },
  };
}
