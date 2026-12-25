/** English strings of saved prompt templates (specs/prompt-template-slots.md, specs/prompt-template-editor.md). */
const promptTemplateMessages: Record<string, string> = {
  "promptTemplates.slash.description": "Fill in a saved prompt template · Tab moves between its placeholders",
  "promptTemplates.create": "Create a template",
  "promptTemplates.picker.title": "Prompt templates",
  "promptTemplates.picker.hint": "Choose a template; Tab and Shift+Tab step through its placeholders in the composer.",
  "promptTemplates.picker.filter": "Filter templates",
  "promptTemplates.picker.loading": "Reading templates.",
  "promptTemplates.picker.empty": "No saved templates yet.",
  "promptTemplates.picker.noMatches": "No template matches the filter.",
  "promptTemplates.picker.noComposer": "Click in a task's composer, then pick the template again.",
  "promptTemplates.save.title": "Save as template",
  "promptTemplates.save.description": "Save this prompt as a reusable template you can insert from /template or run as /name.",
  "promptTemplates.save.scopeGlobal": "All projects",
  "promptTemplates.save.scopeProject": "This project",
  "promptTemplates.save.nameLength": "The name must be 1 to 50 characters.",
  "promptTemplates.save.nameCharacters": "Use letters, numbers, hyphens and underscores.",
  "promptTemplates.save.bodyTooLong": "The template is too long.",
  "promptTemplates.save.saved": "Saved template /{name}.",
  "promptTemplates.save.exists": "A template named /{name} already exists. Pick another name.",
  "promptTemplates.editor.loadFailed": "This template could not be loaded, so saving is blocked to avoid overwriting it.",
};

export default promptTemplateMessages;
