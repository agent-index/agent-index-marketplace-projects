---
name: update-project
type: task
version: 4.2.0
collection: projects
description: The primary input mechanism for project updates — share progress, report blockers, update action items, and log what's happening. Lightweight and conversational.
stateful: false
produces_artifacts: false
produces_shared_artifacts: false
dependencies:
  skills: []
  tasks: []
external_dependencies: []
reads_from: null
writes_to: null
---

## About This Task

Update-project is the daily touchpoint for project work. A member opens a session, says "update project X," and shares what they've been working on, what's done, what's blocked. Claude records everything to the activity log, updates any relevant action item statuses, and can create new action items on the fly.

This task is designed to be fast and conversational — not a form to fill out. The member talks naturally about their work; Claude structures and records it.

### Inputs

The member identifies a project and shares updates in natural language. Updates can include: progress on work, completed items, blockers encountered, new tasks discovered, questions or concerns, or general status notes.

### Outputs

- Activity log entry in `{project}/activity/activity-log.jsonl`
- Updated action items in `{project}/action-items.json` (if applicable)
- Updated `{project}/state/current-state.md`

### Cadence & Triggers

On demand, whenever a member has something to report. Designed for frequent, lightweight use — even a one-sentence update is valuable.

---

## Workflow

### Step 0: Adapter check

**Adapter check (core 4.3.0).** Read the local `mcp-servers/filesystem/adapter.json` (`name`, `version`). Compare versions numerically, one component at a time (2.9.0 is below 2.12.0; 2.10.0 is not below 2.8.0). If `name` is `agent-index-filesystem-gdrive` and `version` is below 2.12.0, or `agent-index-filesystem-onedrive` and below 2.8.0, or the file can't be read, stop before reading anything from the org and say: "This needs a newer filesystem adapter than this computer has ({version}, or "unknown"). Say `@ai:update` to install the one your org has published." This task names org locations by plain path, which older adapters can't resolve for every member.

---

### Step 1: Read Configuration and Identify Project

Read `/projects/setup/collection-setup-responses.md` via `aifs_read` to get `activity_log_enabled`, `action_items_enabled`. Read local `member-index.json` for `member_hash` + `member_folder_id`.

**Tier resolution (4.0):** resolve the project via `/shared/projects-index/` or the member's own private projects → base path (org-public = commons path; private = the address the pointer gives — a shared-private project lives on the owner's drive, C.1.3 `crossdriveread`: on OneDrive the qualified `id:{item_drive_id}:{folder_id}/` when `item_drive_id` is non-null; on Google Drive always the bare `id:{folder_id}/` (the adapter has no qualified form); the bare `id:{folder_id}/` also for older pointers and for the member's OWN private projects on their own drive). Write authority is tier-mechanical (org-public = any member, activity-attributed; private = owner/collaborators). `projects-manifest.json` is retired. <!-- check22-allow:pointer-fallback -->

**Artifact placement rule (design decisions 3/6):** artifacts attached during an update default INTO the project's `artifacts/` (or the named idea's folder) — access inherits structurally, no prompt beyond confirm. Explicit overrides: widening (e.g., org-public artifact from a private project) requires the explicit warning + a hygiene pointer (`type: artifact`, owner, NO parent reference); narrowing relocates into the owner's space + grants via share-idea's grant procedure.

If the member named a project: resolve as above. If not: ask "Which project are you updating?"

Read the project's `current-state.md` via `aifs_read` to understand the current context.

If `action_items_enabled`: read `action-items.json` (`aifs_stat` for its `revision`, then `aifs_read`) and identify items assigned to the current member.

**Channel source check:** If the member's request indicates the update source is a communications channel (e.g., "read the Slack channel and update the project," "check the channel for updates," "sync from Slack"), do not read the channel directly. Instead, hand off to `channel-digest`. That task manages the channel cursor, extracts candidates properly, and writes to the review queue. After channel-digest completes, return here to apply any confirmed updates to the project files. Never read a project's comms channel outside of the channel-digest workflow — even for ad-hoc requests.

**On success:** Proceed to Step 2.

---

### Step 2: Show Context and Collect Update

If the member has open action items on this project, briefly surface them: "You have {N} open action items on this project: {brief list}."

Then ask: "What's your update?"

Let the member speak naturally. They might say:
- "Finished the API integration, PR is up for review"
- "Blocked on the design approval — waiting for Sarah"
- "Started working on the database migration, should be done by Thursday"
- "Found a new issue with the auth flow — we need to handle token refresh"

Accept the full update as provided. Do not interrupt to structure it.

**On success:** Proceed to Step 3.

---

### Step 3: Parse and Categorize

Analyze the member's update and extract:

1. **Progress notes** — what was done, what's in progress
2. **Completed action items** — if the update references finishing something that matches an open action item, flag it
3. **New blockers** — anything the member is waiting on or stuck on
4. **New action items** — things the member mentioned that need to be done (by them or someone else)
5. **Status changes** — any action items whose status should change based on the update

Present the parsed breakdown to the member:

> **Here's what I captured:**
> Progress: {summary}
> {if completed items detected}: Completed: {action item title(s)} — mark as done?
> {if blockers detected}: Blockers: {summary} — {if matching action item: mark as blocked?}
> {if new action items detected}: New action items I noticed: {list} — want me to create these?
>
> Does this look right? Anything to add or change?

Wait for the member to confirm, adjust, or add more.

---

### Step 4: Write

On confirmation:

1. If `action_items_enabled` and the member confirmed action item changes, apply them in one write of `action-items.json` (revision-aware: `manage-action-items` § "Writing `action-items.json`", bug `20260921-8d20ea22-202128-c7e9`):
   - Mark completed items as `completed` with `completed_date: {today}` and append an update entry
   - Mark blocked items as `blocked` with a note about the blocker
   - Create new action items with owners, descriptions, and source referencing this update
   - For any newly unblocked downstream items (items that were `blocked_by` a now-completed item): update their status and note: "{action item title} is now unblocked — {owner} can proceed."

   If this save stops (someone else kept updating the action items), steps 2 and 3 still run; note it for the step 4 message.

2. Update `{project}/state/current-state.md`:
   - Update the `Last Updated` timestamp
   - Increment `Session Count`
   - Update the `Status` one-liner based on the latest state
   - Update `Last Session Summary` with a concise account of this update
   - Update `Open Items` to reflect any changes

3. If `activity_log_enabled`: append the progress note to `{project}/activity/activity-log.jsonl` (follow `/projects/internal/activity-log-append.md` § "Running the append"). Build it **after** step 1, so `completed_items` and `new_items_created` list only the action items actually saved (a save conflict can change a new item's ID):
   ```json
   {
     "timestamp": "{ISO 8601}",
     "type": "update",
     "author_hash": "{member_hash}",
     "author_name": "{display_name}",
     "summary": "{parsed progress summary}",
     "details": {
       "progress": "{progress notes}",
       "blockers": ["{blocker descriptions}"],
       "completed_items": ["{action item IDs}"],
       "new_items_created": ["{action item IDs}"]
     }
   }
   ```

4. Confirm to member. **If the progress note (step 3) wasn't recorded,** the note *is* the member's update (`current-state.md` keeps only a summary the next update replaces), so never say the update was recorded. Say instead: "I saved {only what was actually saved: your action-item changes, {project}'s current status}, but your progress note wasn't added to the activity log: {reason phrase}. Here's what it said: {entry text}." Offer "Want me to try adding just the note again now?" when the reason allows a retry (`/projects/internal/activity-log-append.md` § "Results"); a retry reruns only the append, with the same args file, never the whole update. Otherwise:
   > "Update recorded for '{project name}'."
   > {if action items completed}: "Marked {N} action items as done."
   > {if new action items created}: "Created {N} new action items."
   > {if items unblocked}: "{item title} is now unblocked for {owner}."

---

## Directives

### Behavior

This task should feel like talking to a colleague, not filling out a status form. Accept whatever the member says in whatever order. Don't ask them to categorize their own update — that's Claude's job.

Be proactive about connecting updates to existing action items. If the member says "finished the API work," look for an open action item about API work and offer to close it. But never auto-close — always confirm.

When suggesting new action items extracted from the update, be conservative. Only suggest items that are clearly actionable. "We should think about..." is not an action item. "Need to handle token refresh" is.

Keep the whole interaction under 2-3 minutes for a typical update. This task succeeds by being fast enough that people actually use it.

### Activity-log results

Every append is run as `/projects/internal/activity-log-append.md` § "Running the append" describes, and returns a result (§ "Results"). A result other than *recorded* or *created* never stops this task: carry on and collect the results. At the end of the task, before any hand-off to another task, tell the member once, as § "Reporting to the member" sets out: first the entries not added or not confirmed, then any notices on entries that were added.

### Constraints

Never create action items without member confirmation. Extracted candidates are always suggestions.

Never modify the activity log retroactively. It is append-only.

Never log the full conversational transcript. The activity log captures structured summaries, not raw conversation.

### Edge Cases

If the project has no activity log yet (predates tracking features): the append script creates `{project}/activity/activity-log.jsonl` with the first entry (`/projects/internal/activity-log-append.md` § "Running the append").

If the project has no action-items.json yet: initialize it on first use.

If the member's update doesn't reference any specific action items and has no extractable new items: that's fine. Record the progress note to the activity log and update current-state.md. Not every update needs to touch action items.

If the member updates multiple projects in one session: handle each project separately with its own confirmation cycle.

If the member says "nothing to report": don't force an update. Acknowledge and move on.
