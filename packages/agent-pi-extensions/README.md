# `@narada-core/agent-pi-extensions`

Narada-owned extensions for the independent Pi carrier. The package keeps
carrier workflow behavior in the Narada monorepo instead of treating a global
`~/.pi/agent/extensions` file as source code.

## Installation

Install this local Pi package for a user or project with:

```bash
pi install /absolute/path/to/narada/packages/agent-pi-extensions
```

Use `pi install -l` when the package should be recorded in project-local Pi
settings. Pi must trust the project before loading project-local resources.

## Session bookmarks

Run `/session-bookmarks` to open the bookmark list. Type to filter by label
or workspace. Press **Enter** to resume, **Ctrl+I** to add the current session,
**Ctrl+P** for details, **Ctrl+R** to rename the bookmark, **Ctrl+D** to remove
it, or **F1** for help.

Bookmarks have their own store. Renaming or removing one does not change
the session log or the `/resume` index.

## Session resume (Pi 1.8 TUI)

`/resume` and the configured resume shortcut open Pi's built-in picker.
Pi can read session logs to show previews. `/session-bookmarks` uses its
own store and opens a log only when you select a bookmark. The package no
longer updates the resume index by default.

## Recently used slash commands (Pi 1.8)

The installed package loads this extension by default. Type `/mo` to see
commands that start with `mo` before commands such as `/scoped-models`.
Pi shows exact matches first, then prefix matches, then other substring
matches, then fuzzy matches. In each group, Pi shows the most recently
used commands first. Unused matches keep Pi's normal order. Path
and command-argument completion do not change. Pi saves up to 256 command
names in `recent-slash-commands.sqlite` in the Pi agent directory. The order
survives `/reload` and restart. Command arguments are not saved. Load this
after any extension that replaces the editor so it can wrap that editor.

`/repeat-history [search text]` recalls original Repeat submissions from the
current session branch, including after reload or reopen. It puts the exact
recorded text into the editor without running it. Native Up-arrow restoration
is still managed by Pi; it is not a substitute for this picker.

## Link snippets to context triggers

Run `/on-context-threshold list`. Add or edit a trigger, then choose **Enter
text** or **Use a saved snippet**. Type part of the snippet title to filter the
list, press **Ctrl+P** to preview, or press **Enter** to link it.

Linked triggers use the current snippet text each time they fire. A rename
preserves the link. Use **Copy to editable text** to unlink and keep a separate
copy. If the snippet is deleted, the trigger shows **Missing snippet** and does
not send a follow-up. Existing snippets remain readable and migrate to the
ID-based store on the next snippet change.

## Queue a compaction during a reply

Type `/compact` with optional instructions. Press **Ctrl+Q** on Windows or **Alt+Enter** on other platforms. The status line shows **Compaction queued**. The repeat extension runs the command after Pi finishes the current run and any pending messages. It does not send the command as a prompt. If you abort the run, Pi cancels the request.

## Experimental work queue (Pi 1.7)

Test in a separate profile with Repeat loaded. Disable Ledger and any other
extension that starts follow-up turns automatically. Load `work-queue.ts`
explicitly with `pi -e /absolute/path/to/extensions/work-queue.ts`.

- **Ctrl+Alt+Q** adds the draft and clears it only after validation.
- **`/work-queue`** lists pending items and lets you edit or remove them.
- The queue accepts plain prompts, `/repeat`, and `/repeat-then-notify`. Do not
  submit other work while it is dispatching.
- **`/work-queue skip`** and **`/work-queue retry`** resolve known failures. An
  unconfirmed send pauses the queue and cannot be skipped or retried. Restart
  Pi to start a fresh queue; reload does not cancel a send already in Pi.

The queue is not persistent. It does not change Pi's native shortcuts or
Up-arrow history. The integration probe is `test/pi-queue-probe.mjs` with
`--extension` and the path to Pi 1.7's `dist/index.js`.

## Extension

`repeat-turns.ts` provides bounded sequential repeat and issue-tree traversal
commands:

```text
/repeat <1-200> [--notify] [--compact-every N] <prompt>
/repeat <text containing exactly one integer>
/repeat-then-notify <1-200> [--compact-every N] <prompt>
/repeat-cycle <previous-prompts> <cycles> [--notify] [--compact-every N]
/repeat-then-notify <text containing exactly one integer>
/traverse-issue-tree <1-200> [root objective]
/traverse-resume [1-200]
/repeat-cancel
/repeat-status
```

**Select repeat options without typing flags.** Run `/repeat`, `/repeat-then-notify` or `/repeat-cycle` without arguments. Enter the count (for a cycle, enter the number of prompts and cycles). In **Repeat options**, select:

- **--notify** → **On** or **Off**. On requests one terminal bell at the end. `/repeat-then-notify` starts with On. If you select Off, Pi inserts `/repeat` instead.
- **--compact-every** → **No scheduled compaction**, a preset or **Custom interval**. Each preset shows the number of compactions. Pi compacts only between iterations. For one iteration, select **--compact-every** to increase the count first.
- **Insert command** to put the settings in the editor. For example: `/repeat 20 --notify --compact-every 5`. You can also type the flags in either order before the prompt.

For a repeat, enter the prompt when Pi asks for it. For a cycle, Pi uses the previous prompts. Check the complete command in the editor. Press Enter to start. Esc in a submenu returns to **Repeat options**. Esc in **Repeat options** cancels setup. To select an interval directly in the editor, type the count and a space (both counts for a cycle), use ↑ or ↓ and press Tab. You can also continue typing your prompt without selecting anything.

Use `--compact-every N` (1–200) to compact the session after each group of N completed iterations. For example, `/repeat-then-notify 20 --compact-every 5 Continue implementation` compacts after iterations 5, 10 and 15. Use `1` to compact after each iteration except the last. `/repeat-cycle` counts each replayed prompt, not each group. Tool calls and context follow-ups do not count. Without the option, Pi's usual compaction settings apply.

The next iteration waits for compaction to finish. If the session is too small, the repeat continues without compaction. Pi checks again at the next scheduled interval. Other compaction failures stop the run and show the error. `/repeat-cancel` stops further iterations but does not undo compaction already in progress.

For `/repeat` and `/repeat-then-notify`, the one-argument form treats the
whole argument as the prompt and extracts its turn count only when it contains
exactly one standalone integer. Multiple integers or no integer are rejected.


`/repeat-then-notify` emits one best-effort Windows terminal BEL after the
whole repeat sequence settles. It does not notify after each model/tool turn.

The extension uses the Narada MCP bridge inbox event for traversal opening and
closing polls. It does not own canonical task, graph, or identity authority.
