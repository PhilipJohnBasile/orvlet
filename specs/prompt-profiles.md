# Dynamic prompt size profiles: Full, Compact, and Minimal

## Goal

Provide dynamic system prompt and tool schema interpolation profiles (`full`, `compact`, `minimal`) to adapt the agent's prompt footprint to the model's active context window. Lightweight local models with 8k-16k context limits receive concise instructions and stripped-down tool schemas, while frontier reasoning models receive comprehensive multi-turn guidelines.

## Ownership and Architecture

- **Prompt Profile Rules (`apps/orvlet-cli/packages/core/src/tool/prompt-profile-tools.ts`)**:
  - `auto` profile mode dynamically resolves:
    - `minimal` for context windows <= 8k tokens.
    - `compact` for local endpoints (Ollama, local MLX, llama.cpp) and smaller windows.
    - `full` for large cloud frontier models.
  - An explicit stored preference (`promptProfile: "full" | "compact" | "minimal"`) overrides `auto`.
- **Tool Schema Pruning**:
  - `full`: Registers all offered tools (file operations, shell, MCP, subagents, browser, computer use, chapters, RunCode).
  - `compact`: Keeps core file/shell tools, active MCP, browser/computer use, but omits heavy desktop chapters and RunCode. Stays under 8,400 tokens (the budget's history is in `specs/provider-neutral-models.md`, "Prompt size"). When plan mode is enabled, Compact uses a concise, approval-focused `ExitPlanMode` description while preserving its input schema and user approval flow; Full retains the complete description.
  - Compact retains registered AccountRead and AccountWrite tools for accounts explicitly enabled
    in the current project. Profile selection never grants account access or changes approvals;
    absent account tools stay absent, and Minimal retains its existing policy.
  - `minimal`: Strips to basic file and shell primitives with concise 1-line tool descriptions. Stays under 3,000 tokens.
- **Safety Invariants**:
  - Compact and minimal profiles retain core safety, permission, and confirmation rules.
  - System prompt prefix blocks remain byte-stable across conversation turns to maximize prefix caching.

The main agent marks the stable system prefix for provider caching. Dynamic system context, including the Git status snapshot, follows the last explicit system cache boundary in both prompt profiles.

Compact keeps the full input shapes for credential requests, search and debugging. Short instructions describe safe secret delivery, search flags and debugger steps without repeating parameter descriptions.
