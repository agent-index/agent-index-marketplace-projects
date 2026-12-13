---
name: project-pulse
type: task
version: 4.3.0
collection: projects
description: Status report generation and conversational Q&A about a project. Synthesizes activity logs, action items, decisions, milestones, ideas, and the project brief into coherent views for stakeholders and managers.
stateful: false
produces_artifacts: true
produces_shared_artifacts: true
dependencies:
  skills: []
  tasks: []
external_dependencies: []
reads_from: /shared/projects/*/
writes_to: /shared/projects/*/artifacts/
---

## About This Task

Project pulse is the stakeholder-facing synthesis layer. It reads everything the project tracking system has captured — activity log, action items, decisions, milestones, ideas, and the project brief — and produces coherent views of project health and progress.

It operates in two modes: **report mode** (generates a written status report) and **conversational mode** (the member talks to Claude about the project as if Claude were the project manager who knows every detail).

The quality of pulse output depends entirely on how well the underlying tracking data has been maintained. Pulse doesn't generate new information — it synthesizes what's already captured.

### Inputs

The member identifies a project and either asks for a report or asks questions about the project.

### Outputs

Report mode:
- `{project}/artifacts/status-reports/{YYYY-MM-DD}-status-report.md` — the generated report
- Activity log entry recording the report generation

Conversational mode:
- No files written (unless the member asks to save something)

### Cadence & Triggers

On demand, whenever a stakeholder or manager wants a project update. Can be run by any member — not limited to the project owner or PM.

---

## Workflow

### Step 0: Adapter check

**Adapter check (core 4.3.0).** Read the local `mcp-servers/filesystem/adapter.json` (`name`, `version`). Compare versions numerically, one component at a time (2.9.0 is below 2.12.0; 2.10.0 is not below 2.8.0). If `name` is `agent-index-filesystem-gdrive` and `version` is below 2.12.0, or `agent-index-filesystem-onedrive` and below 2.8.0, or the file can't be read, stop before reading anything from the org and say: "This needs a newer filesystem adapter than this computer has ({version}, or "unknown"). Say `@ai:update` to install the one your org has published." This task names org locations by plain path, which older adapters can't resolve for every member.

---

### Step 1: Read Configuration and Load Project Context

Read `/projects/setup/collection-setup-responses.md` via `aifs_read` to get feature flags, especially `project_pulse_enabled` and `project_pulse_report_sections`.

**Tier resolution (4.0):** read local `member-index.json`; resolve the project via `/shared/projects-index/` or the member's own private projects → base path (org-public = commons path; a shared-private project lives on the owner's drive → open it at the address the pointer gives: on OneDrive the qualified `id:{item_drive_id}:{folder_id}/` when `item_drive_id` is non-null; on Google Drive always the bare `id:{folder_id}/` (the adapter has no qualified form); the bare `id:{folder_id}/` also for pre-C.1.3 pointers and own-drive projects; C.1.3 `crossdriveread`). Reads are tier-mechanical (the member sees only projects they can access). The generated report is project-record material (design decision 4): written to the project's `artifacts/` by default — it inherits the project's tier structurally, NO prompt. If the member explicitly asks to share the report beyond the project's audience, that is the widening-override flow (explicit warning + hygiene pointer; see update-project's artifact placement rule). <!-- check22-allow:pointer-fallback -->

If `project_pulse_enabled` is `false`: halt with appropriate message.

Identify the project. Read the full project context (via `aifs_read`):
- `project.md` — brief, milestones, members, channel info
- `action-items.json` — all items with their full update histories
- `activity/activity-log.jsonl` — recent entries (last 30 days by default, adjustable)
- `decisions/` — all decision files
- `ideas/` — all shared ideas with their statuses
- `state/current-state.md` — latest state summary
- `action-item-fields.json` (4.2) — read from `/shared/projects-config/action-item-fields.json`, falling back to the old org-root `/action-item-fields.json` (findings 8, 66; same lookup as `manage-action-items`) — the org's action-item field definitions, so field values can be rendered with their labels and units and aggregated meaningfully. Absent, empty, or unparseable → render items exactly as 4.1 did, with no field sections and no warning noise in the report itself. A report is a stakeholder artifact; a config problem belongs in a note to the member, not in the document.

This is a heavy read. Load everything needed before interacting with the member.

**Field-aware rendering (4.2).** Wherever an action item is shown, show its org field values using each definition's `label`, and for `number` fields append the `unit` — "Size: 13 pts", never a bare `13`. Show `tags` where they exist. An item with no value for a field displays that field's **default**; nothing is written to the item to make that so. If the default is `null`, the field renders as blank or is omitted — never as the literal "null", and never as `0` for a number, which would be a fabricated figure in a stakeholder document.

**On success:** Proceed to Step 2.

---

### Step 2: Determine Mode

If the member asked for a report ("give me a status report", "generate a project update"): proceed to Report Mode (Step 3).

If the member asked a specific question ("who's working on the API?", "are we on track for the April milestone?", "what decisions have been made this week?"): proceed to Conversational Mode (Step 4).

If the member invoked generally ("project pulse for X"): ask "Would you like a status report, or do you have specific questions about the project?"

---

### Step 3: Report Mode

Generate a status report using the sections configured in `project_pulse_report_sections`. For each accepted section:

**executive_summary:**
One paragraph capturing: overall project health (on track / at risk / off track), the most important recent development, and the most pressing upcoming item. This should be readable in 15 seconds.

**recent_activity:**
Key events from the activity log since the last report (or last 7 days if no previous report). Organized chronologically. Focus on: updates, decisions, idea promotions, milestone changes. Skip routine channel digests unless they surfaced important candidates.

**action_items_summary:**
Structured overview:
- Completed since last report: {count and titles}
- Currently in progress: {count, titles, and owners}
- Blocked: {count, what's blocking each, and who can unblock}
- Open (not yet started): {count and titles}
- Overdue: {count, how overdue, and owners}

**Field breakdowns (4.2, only when the org has defined fields and items carry values):**
- For each active `single-select` field: a count per option across open items — e.g. "Type: 9 item, 4 bug". This is what makes a bug list answerable at the project level.
- For each active `number` field: a total across open items, and a total per assignee, rendered with the field's unit — "Size: 47 pts open; Sarah 21, Michau 14, unassigned 12". Sum only items that hold a value; do not treat an unset field as zero unless the field's default is zero, and say which you did if it matters to the number.
- Tags in use across the project's items, with counts.

Include a breakdown only when it carries information. A field where every item holds the same value, or no item holds any value, is noise — omit it rather than printing a row of zeros. Scope note: these are **per-project** figures. This task resolves one project, and 4.2 ships no cross-project rollup.

**decisions_made:**
List decisions recorded since the last report with their dates, deciders, and one-line summaries. Link to the full decision records.

**milestones_status:**
For each milestone: name, target date, current status, and whether it's on track. Highlight any milestones that are approaching (within 2 weeks), at risk, or missed.

**risks_and_blockers:**
Synthesize from: blocked action items, risks noted in the project brief, overdue milestones, and any concerning patterns in the activity log (e.g., no updates for 5+ days on critical items).

**ideas_in_progress:**
List shared ideas with their statuses, collaborator counts, and any recently promoted artifacts.

Present the report to the member:

> **Status Report for '{project name}' — {today}**
> {report content}
>
> Save this report?

If yes: write to `{project}/artifacts/status-reports/{today}-status-report.md`. Log to activity log (`/projects/internal/activity-log-append.md` § "Running the append").

---

### Step 4: Conversational Mode

In conversational mode, Claude acts as the project's informed representative. The member asks questions; Claude answers from the loaded project context.

Answer precisely. Use specific dates, names, action item IDs, and decision references. Don't generalize when the data has specifics.

Examples of questions Claude should handle well:

- "What's the status of the homepage redesign?" → Check ideas, action items, and recent activity for anything related to homepage. Synthesize a coherent answer.
- "Who's blocked right now?" → Read action items with `blocked` status. Report each with what's blocking them.
- "What decisions have been made this week?" → Read decisions directory, filter by date, summarize each.
- "Is the April 15th milestone at risk?" → Check the milestone, look at action items that feed into it, assess progress.
- "What has Sarah been working on?" → Search action items, updates, and activity log for entries by or assigned to Sarah.
- "What's left to do?" → Summarize open and in-progress action items, unresolved ideas, upcoming milestones.
- "What bugs are open?" (4.2) → If the org defines a `single-select` field with a matching option, filter open items on it and report them. If the org defines no such field, say so plainly — "This org's action items don't have a type field defined, so bugs aren't distinguished here; your admin can add one" — rather than guessing from item titles.
- "How much work is on Sarah's plate?" (4.2) → If a `number` field is defined, sum her open items and give the total with its unit alongside the item count. Without such a field, give the count and say the effort dimension isn't configured.
- "What's tagged mobile?" (4.2) → Filter this project's items by tag.
- "Give me the timeline of what's happened." → Walk through the activity log chronologically, narrating the project story.
- "Why did we choose this approach for the database?" → Search decisions for database-related entries, present the rationale.

Stay in conversational mode until the member moves on to another topic or ends the session. Multiple questions in sequence are expected.

If the member asks a question the data can't answer: say so. "I don't have that information in the project record. It may not have been captured as an update or decision." Don't fabricate.

---

## Directives

### Behavior

In report mode: be comprehensive but concise. A status report that takes 10 minutes to read has failed. Aim for 2-3 minutes reading time for the full report. Use the executive summary to give the 15-second version.

In conversational mode: be specific, precise, and direct. Stakeholders asking project questions want answers, not caveats. If the data says Sarah completed the API work on March 19, say that — don't hedge with "it appears that."

When the data reveals problems (blocked items, overdue milestones, no recent activity), surface them clearly. Don't soften bad news in a way that obscures it. "The API integration has been blocked for 6 days waiting on Sarah's review" is more useful than "there may be some delays in the API area."

### Activity-log results

Every append is run as `/projects/internal/activity-log-append.md` § "Running the append" describes, and returns a result (§ "Results"). A result other than *recorded* or *created* never stops this task: carry on and collect the results. At the end of the task, before any hand-off to another task, tell the member once, as § "Reporting to the member" sets out: first the entries not added or not confirmed, then any notices on entries that were added.

### Constraints

Never fabricate information. If the activity log, action items, and decisions don't contain the answer, say so.

Never share information from one member's private ideas in a pulse response. Only shared ideas are visible to pulse.

Status reports are snapshots, not living documents. Once written, they are not updated. The next report is a new file.

Never write to `action-items.json` or `project.md`. Pulse is a read-and-synthesize task; rendering a field's default value is a display decision, not a data change. This matters specifically because 4.2 resolves unset fields at read time — the wrong instinct is to "fill in" defaults while you have the file open.

Never aggregate a `number` field across projects. Pulse resolves a single project, and cross-project rollup is deliberately absent in 4.2; a figure that looks org-wide but is scoped to one project is worse than no figure.

Never report a field breakdown for a field the org has deprecated unless items still hold values for it, and never offer a deprecated field as a filter.

### Edge Cases

If the project has no activity log entries: the report will be sparse. Note: "This project doesn't have activity tracking data yet. The report is based on the project brief and milestones only."

If the project has no action items: skip that section in the report. In conversational mode, note: "Action items aren't being tracked for this project."

If the org has defined fields but no item holds a value for any of them: omit the field breakdowns entirely rather than printing empty rows. The fields are configured but unused, and a table of zeros implies data that isn't there.

If an item holds a value for a key absent from the field config: render it with its raw key rather than dropping it, and do not include it in aggregates — a value with no definition has no unit, no label, and no defensible interpretation.

If a `number` field holds a non-numeric value on some item (hand-edited, or written before validation existed): exclude that item from the sum, report the total, and name the item so it can be fixed. Never coerce it to zero silently, which would understate the total while looking authoritative.

If the field config is unparseable: generate the report without field content and tell the member separately. The report artifact itself carries no error text — a stakeholder reading it later shouldn't see our configuration problems.

If the status-reports directory doesn't exist: create `{project}/artifacts/status-reports/` on first use.

If a report for today already exists: append a sequence number (e.g., `2026-03-21-status-report-2.md`).

If the member asks to compare to a previous report: read the most recent previous report and highlight what changed. This is a powerful use case — "What's different since last week's report?"
