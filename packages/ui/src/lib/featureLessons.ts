// Interactive feature lessons (specs/app-ui-refresh-2026-10.md §7, ledger row 1849): static
// walkthroughs for Orvlet's main working features, and the finished-lesson record. Pure data and
// storage helpers; the dialog renders them.
import { getSafeLocalStorage, type BrowserStorageLike } from "@/lib/browserEnvironment.js";

export const FEATURE_LESSONS_STORAGE_KEY = "orvlet-feature-lessons";

/** The looping demo drawn for a step; each kind is a small CSS animation in the dialog. */
export const LESSON_DEMO_KINDS = ["typing", "toggle", "rewind", "list", "terminal", "bell"] as const;
export type LessonDemoKind = (typeof LESSON_DEMO_KINDS)[number];

export interface LessonStep {
  title: string;
  /** What to do, in one or two sentences. */
  instruction: string;
  /** The animated demo's caption (also the accessible description of the demo). */
  demoCaption: string;
  demo: LessonDemoKind;
}

export interface FeatureLesson {
  id: string;
  title: string;
  goal: string;
  steps: readonly LessonStep[];
}

export const FEATURE_LESSONS: readonly FeatureLesson[] = [
  {
    id: "plan-mode",
    title: "Plan mode",
    goal: "Have the agent plan first and change nothing until you approve the plan.",
    steps: [
      {
        title: "Switch the composer to Plan",
        instruction: "Open the mode menu in the composer and choose Plan, or cycle modes with the session-mode shortcut.",
        demoCaption: "The composer mode changes from Ask to Plan.",
        demo: "toggle",
      },
      {
        title: "Describe the goal",
        instruction: "Type what you want done. In Plan mode the agent can read and search but cannot edit files or run changing commands.",
        demoCaption: "A prompt is typed and sent.",
        demo: "typing",
      },
      {
        title: "Review and decide",
        instruction: "Read the plan, then accept it, reject it, or add a short note with your decision.",
        demoCaption: "The plan card offers Accept and Reject with a note.",
        demo: "list",
      },
    ],
  },
  {
    id: "rewind",
    title: "Rewind and checkpoints",
    goal: "Go back to an earlier point of a task, with or without its file changes.",
    steps: [
      {
        title: "Open the checkpoint tree",
        instruction: "Open Checkpoints from the command palette or its shortcut to see every restore point of the task.",
        demoCaption: "The checkpoint tree lists earlier turns.",
        demo: "list",
      },
      {
        title: "Pick a point",
        instruction: "Choose the turn to return to. The preview names the files that would change before anything is restored.",
        demoCaption: "A turn is selected and the preview lists files.",
        demo: "rewind",
      },
      {
        title: "Restore",
        instruction: "Confirm to restore the conversation, the files, or both. Your later turns stay available as a branch.",
        demoCaption: "The task returns to the chosen turn.",
        demo: "rewind",
      },
    ],
  },
  {
    id: "skills",
    title: "Skills",
    goal: "Teach the agent a repeatable way of working and reuse it in any task.",
    steps: [
      {
        title: "Find your skills",
        instruction: "Open Settings, then Skills, to see the skills Orvlet found in your project and your home folder.",
        demoCaption: "The Skills list shows names and descriptions.",
        demo: "list",
      },
      {
        title: "Use a skill",
        instruction: "Type / in the composer and pick a skill, or let the agent choose one that matches your request.",
        demoCaption: "The slash menu filters to a skill.",
        demo: "typing",
      },
      {
        title: "Turn a task into a skill",
        instruction: "From a finished task's menu choose Turn into skill, review the draft, and save it only if it is right.",
        demoCaption: "A draft skill card with Save skill.",
        demo: "toggle",
      },
    ],
  },
  {
    id: "hooks",
    title: "Hooks",
    goal: "Run your own command before or after the agent uses a tool.",
    steps: [
      {
        title: "Open Hooks",
        instruction: "Open Settings, then Hooks, to see the hooks that apply to the current project.",
        demoCaption: "The Hooks list with a Add hook button.",
        demo: "list",
      },
      {
        title: "Choose an event",
        instruction: "Pick when it runs (for example before a tool call) and which tools it matches.",
        demoCaption: "An event and a tool matcher are chosen.",
        demo: "toggle",
      },
      {
        title: "Write the command",
        instruction: "Enter the command. Orvlet shows exactly what will run, and a hook can block a tool call by exiting with an error.",
        demoCaption: "A command is typed and saved.",
        demo: "terminal",
      },
    ],
  },
  {
    id: "background-tasks",
    title: "Background tasks",
    goal: "Let long work keep running while you do something else, and come back to the result.",
    steps: [
      {
        title: "Start work in the background",
        instruction: "Send a prompt with the send-in-background shortcut, or let the agent start a long command in the background.",
        demoCaption: "A new task starts without taking over the window.",
        demo: "typing",
      },
      {
        title: "Watch it",
        instruction: "Open the Background tasks pane to see what is running and its output. The sidebar shows which tasks need you.",
        demoCaption: "The pane shows a running command and its output.",
        demo: "terminal",
      },
      {
        title: "Get notified",
        instruction: "Orvlet notifies you when a task finishes or needs approval. Choose which events notify you in Settings, then General.",
        demoCaption: "A notification arrives when the task finishes.",
        demo: "bell",
      },
    ],
  },
];

export function findFeatureLesson(id: string): FeatureLesson | undefined {
  return FEATURE_LESSONS.find((lesson) => lesson.id === id);
}

/** Finished lesson ids that still exist; anything else in storage is dropped. */
export function sanitizeFinishedLessons(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const known = new Set(FEATURE_LESSONS.map((lesson) => lesson.id));
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry === "string" && known.has(entry)) seen.add(entry);
  }
  return FEATURE_LESSONS.map((lesson) => lesson.id).filter((id) => seen.has(id));
}

export function readFinishedLessons(storage: BrowserStorageLike | null = getSafeLocalStorage()): string[] {
  try {
    const raw = storage?.getItem(FEATURE_LESSONS_STORAGE_KEY);
    return raw ? sanitizeFinishedLessons((JSON.parse(raw) as { finished?: unknown }).finished) : [];
  } catch {
    return [];
  }
}

export function writeFinishedLessons(
  finished: readonly string[],
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): void {
  try {
    storage?.setItem(FEATURE_LESSONS_STORAGE_KEY, JSON.stringify({ finished: sanitizeFinishedLessons(finished) }));
  } catch {
    // Progress is a convenience; a storage failure never blocks a lesson.
  }
}

/** Marks a lesson finished (or not) and returns the new list, in lesson order. */
export function setLessonFinished(finished: readonly string[], lessonId: string, done: boolean): string[] {
  if (!findFeatureLesson(lessonId)) return sanitizeFinishedLessons(finished);
  const next = done ? [...finished, lessonId] : finished.filter((id) => id !== lessonId);
  return sanitizeFinishedLessons(next);
}
