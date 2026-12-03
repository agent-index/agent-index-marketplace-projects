# Activity Log Append (internal procedure)

**Used by:** every projects capability that adds an entry to a project's `activity/activity-log.jsonl`: channel-digest, create-idea, create-project, manage-action-items, manage-ideas, project-decide, project-pulse, share-idea, transition-project and update-project. Each one cites this file at the step where it appends. Read it by plain path: `/projects/internal/activity-log-append.md` (needs filesystem adapter gdrive 2.12.0 / onedrive 2.8.0, which this collection requires).

**Why it exists.** Two failures:
- An unguarded append can silently drop another member's entry if both write at once.
- Bug `20261021-6b8d7f00-100220-5106` wiped a project's whole log. `aifs_read` returned the raw JSONL, the agent tried to parse it as one JSON document, the parse failed silently, and it wrote back only the new entry.

The rules that prevent both are carried out by a tested script, `/projects/apps/activity-log-append/append.mjs`, not by hand. It reads the log, checks every line, adds exactly one line, writes only if nobody else wrote in between, reads the log back to confirm, retries, and prints one result.

`{log}` below is `{project base}/activity/activity-log.jsonl`, with `{project base}` as the calling task resolved it (org-public → `/shared/projects/{slug}`; private → the task's existing `id:` form for the project folder).

## The file format

The log is JSONL: one complete JSON object per line, LF line endings, and a trailing newline. The entries in task files are shown pretty-printed for reading; the script writes each one compact, on a single line. Never wrap the log in an array or an object, never parse the whole file as one JSON document, and never write to the log any way other than through the script.

## Running the append

1. **Once per conversation,** make a private temp directory (`mktemp -d`) and remember its **literal path**: each shell call is separate, so a variable like `$D` doesn't carry over. On Windows (Git Bash), record it as a native path (`cd <dir> && pwd -W`), and use native paths for `project_dir` and `line_file` in the args file below (Git Bash converts command-line arguments, not file contents). The script also resolves a relative `line_file` against the args file's folder and, on Windows, rewrites a `/x/...` path to `X:/...`.
2. **Fetch the script once per conversation:**
   `bash <project_dir>/mcp-servers/filesystem/aifs-exec.sh aifs_read '{"path":"/projects/apps/activity-log-append/append.mjs"}' > <dir>/append.mjs`
   If the command exits non-zero, or the file's last line (ignoring a trailing `\r`) isn't `// AIFS:FILE-END`, fetch it once more; still wrong → the result is `not_recorded`, reason `rules_unavailable`.
3. **For each entry,** write an args file from the shell (in Cowork the file tools can't write to that temp directory) with a quoted heredoc and an unusual delimiter, so `$`, backticks and quotes in member text survive:

   ```
   cat > <dir>/args-1.json <<'ALA_ARGS_7f3c'
   {"project_dir": "<project_dir>", "log": "{log}", "project_base": "{project base}",
    "tier": "org_public" | "private", "line_file": "<dir>/line-1.txt",
    "entry": { ...the entry object... }}
   ALA_ARGS_7f3c
   ```

   Use a **new** line-file name for each entry (`line-1.txt`, `line-2.txt`, ...). Then run `node <dir>/append.mjs <dir>/args-1.json` with the shell call's timeout at the host's maximum (180000 ms in Cowork, measured in the 2026-12 test round); the script's own 150-second budget fits under it. Parse the one JSON line it prints.
4. A run that is killed or times out at any cap counts as `unconfirmed`. Rerunning the **same** args file (same line file) is always safe: the script never adds the same entry twice.
5. `node` missing, or the script failing to start → `not_recorded`, reason `rules_unavailable`. **Never append to the log any other way.**

## Results

The script prints `{"result", "reason", "line", "error", "detail", "notices", "web_url", "fixer", ...}`.

| `result` | Meaning |
|---|---|
| `recorded` | The entry is in the log. |
| `created` | The log didn't exist; it was created with this entry. Report it exactly as `recorded`. |
| `not_recorded` | The entry was not added; `reason` says why. |
| `unconfirmed` | A write may have landed but couldn't be checked. |
| `carried` | Carry mode only (transition-project 3B.5): read `carried`, `already`, `failed` and `bad_source_lines`; the caller may archive the old log only when `failed` and `bad_source_lines` are both empty. A `failed` entry with `line: null` means the final check couldn't be completed (`post_read_failed` or `time_budget`). |
| `already_archived` | Carry mode only: the source log is already an archive stub; nothing to carry. |

| `reason` | Meaning | Retry offered? |
|---|---|---|
| `busy` | Others kept writing at the same moment (5 tries). | yes |
| `write_failed` | The log couldn't be saved (`error` names the backend error). | yes |
| `damaged_line` | Line `line` of the log isn't a valid entry; nothing more was written (see `notices`). | no |
| `unreadable` | The log couldn't be read (`detail` / `error`). | yes |
| `refused` | The backend refused the write (`error`, e.g. `ACCESS_DENIED`). | yes |
| `not_absent` | The log seemed missing but a listing shows it; nothing created. | yes |
| `archived` | The project has moved (its log here is an archive stub). | no |
| `rules_unavailable` | The script couldn't be fetched or run (set by you), or the tools can't run here (set by the script). | yes |
| `script_error`, `self_check`, `line_file_mismatch` | A defect or a reused line file; nothing more is written. | `script_error` yes; others no |
| `time_budget`, `post_read_failed` | Ran out of time, or couldn't read the log back. | yes (as a check when `unconfirmed`) |

`notices` can hold `lost_history` (earlier entries disappeared from the log while this run worked: someone edited or replaced it) and `two_logs` (two people created the log at the same moment, so there are now two). `fixer` is "the project owner or an org admin" for an org-public project and "the project owner or a collaborator" for a private one. `web_url` links to the log.

## Reporting to the member

A result other than `recorded` or `created` **never stops the calling task** (channel-digest is the one exception; it says so itself). Carry on, and collect every result. At the end of the task, before any hand-off to another task, tell the member once:

1. **Entries not added or not confirmed:** "I saved {what was actually done}. I couldn't add {one entry / these N entries} to {project}'s activity log: {for each: what it recorded, and the reason phrase}." Add "Nothing in the log was changed." only if every failure was `not_recorded` without `lost_history`. Offer "Want me to try adding {it/them} again now?" only for the reasons marked "yes" above, and not when a `two_logs` notice is present.
2. **Notices on entries that were added.**

Reason phrases:

| Reason / notice | Phrase |
|---|---|
| `busy` | "someone else was updating the log at the same time" |
| `write_failed` | "the log couldn't be saved ({error})" |
| `damaged_line` | "the log has an entry I can't read (line {line}), so I didn't add to it, to avoid damaging the history. {fixer} can fix it: download the log ({web_url}), correct or delete line {line}, and upload it back as a new version of the same file." |
| `unreadable` | "I couldn't read the log ({detail}, or {error} when there is no detail)" |
| `refused` | "the log couldn't be written ({error})"; for `ACCESS_DENIED` on Google Drive add ", or Drive was busy" |
| `not_absent` | "I couldn't confirm whether the log exists" |
| `rules_unavailable`, `script_error`, `self_check`, `line_file_mismatch` | "I couldn't run the projects collection's log rules ({detail})" |
| `archived` | "this project has moved to a new location; run the task again so I use the new one, if you still have access to it" |
| `time_budget` (not_recorded) | "it took too long, so I stopped before writing anything" |
| `unconfirmed` (any reason) | "I may have added it, but couldn't check ({detail}). Want me to check now? I'll add it only if it's missing." |
| `lost_history` | "some earlier entries I'd just read are no longer in the log; someone may have edited or replaced it. {fixer} can recover them from the file's version history ({web_url})." |
| `two_logs` | "{project} now has two activity logs, created at the same moment by two people. {fixer} should combine them into one." |

## Retrying and checking

To retry or check an entry, rerun the **same** args file. The line file holds the exact entry line, timestamp included, so the script finds it if it's already there and never adds it twice. If the line file is gone (for example in a later conversation), don't rerun: tell the member you can't check without risking a duplicate.

## Known limits

On Google Drive the "write only if unchanged" check and the write are two separate calls (Drive has no conditional update). The script narrows the gap by reading the log back after every append, and again about seven seconds later (creating a missing log uses two reads five seconds apart), and re-adds the entry when the later read no longer shows it; in the 2026-12 test round this second read was needed because, with two members writing at the same instant, the other upload often lands just after the first read-back. Two writes can still, rarely, lose one unnoticed if an upload lands later than that. Creating a missing log can't be guarded on either backend, so the same narrow window applies when two people add a project's very first entry within seconds. A log moved to the Google Drive trash after the script's check can receive the entry unnoticed. These are adapter limits, recorded for a later adapter release.
