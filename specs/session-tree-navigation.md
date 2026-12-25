# Session Tree Navigation (`/tree`) Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Purpose
Define the architecture, state structure, and user interaction for visual session tree navigation in Orvlet, addressing Parity Ledger Row 164 / Index 163 (Pi: Session tree navigation (`/tree`)).

## Context & Principles
In a local-first conversational workbench (`AGENTS.md`), tasks branch whenever users retry a turn, edit previous instructions, or fork a task.
1. **Full History Preservation**: Undone and abandoned branches are never permanently discarded unless explicitly pruned by the user.
2. **Deterministic Tree Projection**: A session tree represents the complete acyclic directed graph (DAG) of conversation turns, forks, and checkpoint nodes.
3. **Safe Leaf Navigation**: Users can switch the active conversation pointer (`activeNodeId`) between parallel branches without corrupting intermediate state or mutating filesystem checkouts prematurely.
4. **Exportable ASCII / Textual Representation**: Provides instant terminal `/tree` rendering alongside visual graphical dialogs.

## Data Structures
- `SessionTreeNode`:
  - `nodeId`: Unique string ID of the node.
  - `parentId`: Optional string ID of the parent node (null for root).
  - `title`: Human-readable summary of the turn.
  - `turnIndex`: 0-indexed turn number.
  - `createdAt`: ISO 8601 timestamp.
  - `isCurrent`: Boolean flag indicating if this node is on the active path.
  - `branchName`: Optional label identifying the named fork.
- `SessionTreeState`:
  - `rootId`: Root node identifier.
  - `activeNodeId`: Current tip of the conversation.
  - `nodes`: Array of `SessionTreeNode`.

## Operations
- `buildTree(nodes)`: Validates node parent-child relationships and detects cycles.
- `switchActiveNode(nodeId)`: Moves the active conversation cursor to the target node.
- `pruneBranch(nodeId)`: Removes an abandoned branch subtree upon user confirmation.
- `renderAsciiTree()`: Generates tree visualization for terminal and CLI `/tree` command.
