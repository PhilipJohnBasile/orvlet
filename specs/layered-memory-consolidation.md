# Layered Memory with Local Consolidation

> **Status.** Layered project memory with salience, decay, merge and a consolidation pass is
> implemented and specified in [agent-memory.md](agent-memory.md) ("Layers", "Ranking",
> "Consolidation"): identity, pinned, episodic and semantic layers on the existing memory files,
> BM25 recall weighted by salience and episodic decay, near-duplicate merges and archiving of faded
> episodic memories (lossless: everything goes to `archive/` and can be restored).
>
> The screen-timeline part below (capturing the screen, OCR and a visual timeline) is **planned,
> not implemented**. A work-in-progress simulation of it was removed on 2026-09-29 because it
> returned invented results; any file, service or dialog named below does not exist.

## Screen timeline (planned)

Continuous local screen and episodic memory timeline indexing visual context, OCR text and
application metadata with automated salience decay and consolidation. It would reuse the layers,
salience and decay rules of `agent-memory.md` for its episodic entries. Capturing the screen needs
the user's explicit consent and macOS Screen Recording permission, and must never start on its own.
