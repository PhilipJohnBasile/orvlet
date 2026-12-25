# Dynamic Skill Router Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## 1. Overview
The Dynamic Skill Router (SkillRouter) resolves the prompt-bloat pathology documented in recent agent research ("Agent Skills Can Be Harmful"). Packing dozens of static tools and skills into agent system prompts degrades reasoning and causes premature tool-calling failures. The SkillRouter dynamically retrieves only the top 3–5 relevant skills and tool definitions per turn based on prompt intent and active editor context.

## 2. Requirements
1. **Context-Aware Intent Scoring**:
   - Score available skills using lexical keywords, semantic tag matching, and active editor file extension relevance.
   - Boost skills when active file types match skill target extensions (e.g. `.sql` boosts database tools, `.tsx` boosts frontend tools).
2. **Selective Schema Manifest Formulation**:
   - Return bounded list of active tools (default max 4 skills / 12 tools).
   - Prune unselected tool schemas from the model prompt.
3. **Telemetry & Visuals**:
   - Expose inspector showing matching scores, trigger reasons, and active tool sets.
