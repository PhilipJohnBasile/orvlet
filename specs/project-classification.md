# Organize tasks into collections with a model

## Goal

The user asks a model they choose to file their unfiled tasks into collections
(`specs/sidebar-organization.md`) and to write a one-sentence description of each collection.
The model only proposes; the user reviews every assignment and description and applies them.
A task's project (its workspace folder) never changes: in Orvlet a task belongs to the folder it
runs in, so "projects" in the sense of filed groups of conversations are collections.

Design reference: Claude's automatic project filing and project descriptions. No code was copied.

## What is sent

- Opening **Organize tasks…** (the Collections section menu of the sidebar) shows the model choice (the enabled models of configured providers) and exactly what
  the request will contain before anything is sent:
  - up to 100 tasks that are in no collection (not archived, not temporary, not Scheduled): each
    task's id, title and project folder name;
  - the user's collections (not Scheduled): title and current description.
- No message text, file content or path beyond the folder name is included.
- **Suggest** sends one request through the current project's agent
  (`IOrvletAgentService.generateWorkspaceText`, query source `task_organization`, the model's first
  reasoning level, 2,048 output tokens, 120-second timeout), asking for one JSON object:
  `{"assignments": [{"taskId": "...", "collection": "..."}], "collections": [{"name": "...",
  "description": "..."}]}`. The object is the first balanced JSON object of the answer
  (`@orvlet/shared/json-object`: bounded recovery from stray braces, at most 256 KiB read).

## Validation of the answer

- Assignments whose task id was not sent are dropped; a task appears at most once (first wins).
- A collection name is 1–60 characters; an existing collection matches by name without regard to
  case. At most 8 new collections; assignments to further new names are dropped.
- Descriptions are one line, at most 200 characters; longer ones are cut.
- An answer without such an object is an error shown in the dialog; nothing changes.

## Review and apply

- The dialog lists each proposed assignment (task title, folder, proposed collection, marked
  **new** when it would be created) with a checkbox (on by default), and each proposed description
  with an editable field and a checkbox.
- **Apply** creates the checked new collections (`createTaskGroup`), sets the checked tasks'
  collections (`setTaskCollection`) and saves the checked descriptions
  (`setTaskGroupDescription`). Nothing is applied without **Apply**; **Cancel** changes nothing.

## Collection descriptions

- `task_groups.description` (tasks database migration `0012_task_group_description`, nullable);
  `OrvletTaskGroup.description`. The repository trims it to 200 characters; empty clears it.
- `IOrvletTaskService.setTaskGroupDescription({ groupId, description, workspaceScopes })`;
  Scheduled cannot be changed. In the Collections view the collection title's tooltip is
  "<title>: <description>" and the description is its accessible description.

## Verification

- `packages/ui/test/taskOrganization.test.ts`: the request content (unfiled tasks only, limits, no
  paths), answer validation (unknown ids, duplicates, name matching, the new-collection limit,
  description length) and the apply plan.
- `packages/services/test/taskGroupDescription.test.ts`: the migration, setting and clearing a
  description, Scheduled refused, and the description in the grouped structure.
- `apps/orvlet-cli/packages/bootstrap/test/v4-task-organization.test.ts`: the request built from
  task titles goes through `workspace/generateText` to a scripted model on 127.0.0.1 and its
  answer validates into the expected plan.
