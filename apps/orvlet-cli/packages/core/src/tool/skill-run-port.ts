// What a loaded skill asks of the run while it is active (row 1834, specs/skill-run-settings.md):
// tools removed, a reasoning effort and a persistent memory. The Skill tool calls this port; the
// runtime implements it and applies the effects to the rest of the turn.
export interface SkillRunEffects {
  skill: string;
  /** Reasoning level the skill asks for; applied when the model offers it. */
  effort?: string;
  /** Tools removed from the model's tool list until the turn ends. */
  disallowedTools: readonly string[];
}

export interface SkillRunPort {
  /** The skill became active in the current turn. */
  activate(effects: SkillRunEffects): void;
  /** The skill's body the model just received; the runtime restores it after a compaction. */
  loaded?(skill: { name: string; qualifiedName?: string; path?: string; content: string }): void;
  /**
   * The skill's persistent memory text for the model (its folder and index), or undefined when
   * memory is off for the project or task. The folder is created.
   */
  memoryPrompt(input: { skill: string; scope: "user" | "project" | "local" }): Promise<string | undefined>;
}
