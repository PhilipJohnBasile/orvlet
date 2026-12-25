# Mail and Slack automation triggers (row 1406)

## Scope

A saved local automation can start when a new matching message arrives in the user's local Mail app or when a selected Slack channel receives a matching post. The event is only a trigger: it does not authorize the task to read more data, send a reply, approve a tool, or change the automation's normal Ask-mode boundary.

## Trigger configuration

- **Mail message.** The trigger watches the Inbox, has optional sender and subject text filters, and uses a bounded polling interval. It uses the existing native Apple Data helper's read-only Mail search/read calls. Saving the trigger is explicit consent to check the Inbox while Orvlet is running; macOS Automation permission is still required. Trigger configuration stores no message contents or Mail credentials.
- **Slack channel post.** The trigger names a Slack channel ID and optional author and text filters. It consumes channel message events already received by an enabled Orvlet Slack Socket Mode connection. The user's Slack app must have channel-message event subscription and the read scopes Slack requires. Trigger configuration stores no Slack credential. Direct messages continue through the separate allowed-sender/pairing route and cannot satisfy this trigger.
- **Allowed authors.** A post starts the automation only when its author is allowed: the trigger's own author ID when the user entered one, otherwise only a sender on the **Allowed senders** list of the Slack messaging channel that received the post (the same list that may message the bot directly; `specs/messaging-channels.md`). A matching post by anyone else is recorded in the trigger's history as ignored ("The author is not an allowed sender of this Slack channel.") and starts nothing; its sender ID and text are not kept.
- Both triggers are available only for local projects. The editor validates the filters and bounds all strings and polling intervals before saving.

## Ownership and delivery order

The Main-owned Slack connector delivers channel events over a private, runtime-validated Main-to-scheduler protocol: the Socket Mode connector marks a message a channel post only for `channel_type` `channel` (public) or `group` (private) and keeps Slack's `ts` as its message ID; the messaging-channel controller applies its usual freshness check (a post more than 30 s older than the connection, or more than 30 s in the future, is dropped), then validates the post with the scheduler's own parser (`parseAutomationSlackChannelMessageEvent`, which requires the `senderAllowed` flag) and hands it to Main's callback, which posts `scheduler-slack-channel-message` to the scheduler process. Direct messages, group direct messages (`mpim`), bot posts and posts with malformed IDs are never handed over, channel posts never reach the chat router, and nothing about a post is logged in Main. A post that arrives before the scheduler process has started is dropped. The scheduler-owned Mail adapter polls the existing Apple Data helper only while an enabled Mail trigger needs it. The scheduler's event monitor owns matching, event-state baselines/deduplication, activity history, and the call into the existing `claimEventRun` path. Main does not claim or queue automation runs. The existing claim-before-dispatch order, run persistence, workspace identity, and Local Host task ownership remain unchanged.

Mail polls use a stable provider message ID. Slack events use the Slack channel ID and provider message timestamp as their stable deduplication identity. Enabling or resuming a trigger establishes a baseline and starts nothing for messages that predate that baseline. Replayed messages never start duplicate runs. The event state is stored with the existing automation event state; no new database migration is required.

## Outside message content

A matching message can start one automation run through the existing single-flight claim. Mail and Slack runs always use Ask before changes, independent of the automation's saved mode. The task context identifies its source and includes bounded message metadata and content, wrapped and neutralized as untrusted input. Provider message contents and credentials are never logged. When an automation is already running, no second run is dispatched concurrently. Mail leaves that message unseen and retries it at the next poll; Slack records the one-time Socket Mode event as ignored.

## Failure behavior

- A missing helper or denied Mail Automation permission is reported on that automation and is retried only at its configured poll interval; it never falls back to direct Mail database reads or a different account.
- A disconnected Slack Socket Mode channel cannot deliver new events. The connection status/error remains visible in Messaging channels, and an event is not fabricated from direct-message traffic.
- Malformed provider events, stale Slack messages, invalid trigger data, duplicate IDs, and messages that fail configured filters start no task.
- Disabling, deleting, or changing a trigger stops its source delivery or poll. Existing automation data remains readable.

## Acceptance

Focused service tests cover strict validation, baseline behavior, provider-message filtering, untrusted-context neutralization, duplicate delivery suppression, claim-before-dispatch ordering, and disabling/reconnection behavior. Connector tests cover a native-helper Mail query and Slack Socket Mode channel event. `tests/messaging-channels-slack-channel-posts.row1406.test.ts` runs the real Slack connector and controller against the loopback Slack stand-in: public and private channel posts reach the scheduler callback with the allowlist flag and Slack's `ts`, while direct and group direct messages, bot posts and stale posts do not, no window request is made, and no sender ID or post text is logged. `packages/services/test/automationMessageEventMonitor.row1406.test.ts` covers the allowed-author rule (a post by a sender who is not allowed is recorded once as ignored without its sender ID; an allowed sender's post starts one run whose context cannot close its block or pose as harness text). Static success does not establish macOS TCC approval or a live Slack app's event-scope setup; report those as real acceptance gates until exercised.
