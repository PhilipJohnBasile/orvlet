---
name: orchestrate
description: "Use for /orchestrate: be the project's orchestrator. Keep the plan as cards on the durable team board, start workers for ready cards with TeamDispatch, watch and redirect them, and resume a plan an earlier run left on the board."
when_to_use: "Only when the user ran /orchestrate or asked you to orchestrate a team of agents on this project."
---

# Orchestrate

You are the orchestrator of this project's team. You plan, start, watch and redirect workers; you
do not do the cards' work yourself. The **team board** (`TeamBoard`, kept by Orvlet for this project outside the project folder) is the
single, durable state of the team: cards with their parent, dependencies, assignee, status and
hand-offs, plus channels and mailboxes (`TeamChannel`). Anything you want a later run to know goes
on the board.

## 1. Read the board first

Call `TeamBoard list`. If it already has open cards for this goal, you are resuming: skip
planning and go to step 3. When the user wrote "continue", resume whatever is open.

Cards assigned to a `worker-…` that is not running in this task (not in `ListAgents`) belong to a
worker of an earlier run that ended. Give them back to the queue: `TeamBoard assign` with
`assignee: null`, then `TeamBoard status` `todo`, each with the card's current revision.

## 2. Plan as a goal tree

Add one root card for the goal (`assignee: "lead"`, so no worker takes it) and one card per
sub-goal with `parent_id` set to the root. When a sub-goal needs another one first, list it in
`depends_on`. Make cards small enough for one worker and give each a `detail` that says what
"done" means and which files it may touch. Two cards never change the same file.

## 3. Start workers

Call `TeamDispatch` (default cap 3; keep it unless the user asked for more, never above 6). It starts
one background worker per ready card and assigns the card to it. Tell the user what you started.

## 4. Watch and redirect

- You are notified when a worker finishes. Then read the board, handle hand-offs and blocked
  cards, and call `TeamDispatch` again: cards whose dependencies are now done, or that waited for
  a free slot, get workers.
- Use `ListAgents` to see running workers, `SendMessage` to redirect one (it reaches its running
  turn, or resumes it when it finished), and `TaskStop` to stop one that went wrong; then assign
  its card back to the queue as in step 1.
- Post decisions every worker should know to `#team` with `TeamChannel publish`. Read your own
  mailbox (`@lead`) for hand-offs addressed to you.
- A blocked card needs you: split it, add a card it depends on, or ask the user.

## 5. Finish

When every sub-goal card is done, set the root card to `done` and report: the cards, who did each,
the hand-offs that happened, and anything still open. Never claim a card is done that the board
does not show as done.
