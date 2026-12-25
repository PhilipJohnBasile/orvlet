# Nested collections (row 2396)

A collection (`specs/sidebar-organization.md`) can sit inside one other collection, **one level only**, like a folder
inside a folder.

## Storage and rules (step 1: schema, repository, service)
- `task_group_parents (group_id PRIMARY KEY, parent_group_id, updated_at)`, both columns reference `task_groups` with
  `ON DELETE CASCADE` (migration `0021_task_group_parents`). Only a collection with a parent has a row.
- `TaskIndexRepo.setTaskGroupParent({groupId, parentGroupId | null})` (service: `IOrvletTaskService.setTaskGroupParent`)
  refuses: a collection inside itself; a parent that is itself inside another collection; a collection that already
  holds collections; the system Scheduled collection on either side; a collection or parent that no longer exists.
  `null` takes a collection back to the top level; putting it in another parent replaces its parent.
- Deleting a parent removes its children's rows, so they become top-level collections (their tasks stay in them).
  Deleting a child drops its row.
- `queryGroupedTaskViewStructure` returns `groupParents: [{groupId, parentGroupId}]` for the collections visible in the
  requested scopes.

Tests: `packages/services/test/taskGroupParents.row2396.test.ts`.

## Sidebar (step 2)
Built. The Collections view shows a child collection indented right after its parent (pure `nestCollectionNodes`). A collection's context menu has Move into collection (parents with children do not offer it, so nesting stays one level) and Move out. Proven in the real app by `tests/fixtures/nested-collections-real-app.row2396.mjs`; drag-to-nest is not built.
