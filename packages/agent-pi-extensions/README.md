# `@narada-core/agent-pi-extensions`

Narada-owned extensions for the independent Pi carrier. The package keeps
carrier workflow behavior in the Narada monorepo instead of treating a global
`~/.pi/agent/extensions` file as source code.

## Installation with the patched runtime

**Installation agents:** Follow [INSTALL.md](INSTALL.md) in the archive root.

For the standalone distribution, use Node.js 22.19 or later (tested with 24), npm, Bash, curl, tar, sha256sum and GNU patch. On Windows, use Git Bash. Extract the archive into an empty directory. From that directory or this package directory, run:

```bash
bash distribution/narada-pi install
"$HOME/.narada-pi/bin/narada-pi"
```

The installer downloads the Pi v1.11.0 source from GitHub, verifies its SHA-256 digest, applies the four patches and builds the changed runtime modules against locked npm dependencies. It loads all 16 extensions and runs the SDK checks before it selects the release. The build is for runtime use, not a replacement SDK for development. No Narada checkout, Marici project or MCP installation is necessary.

The launcher uses the standard Pi profile but disables automatic extension discovery. Only the 16 package extensions are requested. It does not replace `pi` or register a global package. Do not also install this package with `pi install` for this launcher. To use a separate profile, set `PI_CODING_AGENT_DIR` before launch. Use `/login` if necessary.

To upgrade, repeat the install command from a newer package. To list releases or select an earlier installation, run:

```bash
"$HOME/.narada-pi/bin/narada-pi" releases
"$HOME/.narada-pi/bin/narada-pi" use RELEASE_NAME
```

Set `NARADA_PI_HOME` to an absolute path to change the installation directory. Use the same value for installation and launch. To make a transfer archive from this directory, run:

```bash
tar -czf narada-pi-1.11.0-narada.5.tar.gz INSTALL.md README.md package.json distribution patches extensions communication test/participant-sdk-disposal.mjs test/participant-display.mjs
```

## Extensions only (existing Pi runtime)

Install this local Pi package for a user or project with:

```bash
pi install /absolute/path/to/narada/packages/agent-pi-extensions
```

Use `pi install -l` when the package should be recorded in project-local Pi
settings. Pi must trust the project before loading project-local resources.

## Tool output display

The terminal starts each session with `Tool view: hide · shells hidden · F8: compact`. Press **F8** or **Ctrl+Shift+M** to change the view. The footer shows the current view and the next view.

```text
hide → compact → single-line → model-visible → full-output → hide
```

**Hide** removes supported built-in tool calls and text results from the display. **Compact** shows Pi's preview. **Single-line** shows the first line of the call only. **Model-visible** uses the same native preview as **Compact**. **Full-output** expands Pi's output. These settings do not stop tools, change the results sent to Main or remove data from session history. Pi can display images separately. Do not use this setting to protect secrets.

The package controls `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` and `powershell` when Pi supplies them. Extension tools keep their own renderers. Hidden previews supply no rendered text to participants. Separate tool result sharing permissions still apply. If `narada-mcp` supplies the tool view, the package leaves the keys and footer to that extension.

## Auto-response

Run `/auto-response`. Select **Codex request blocked** to switch it on or off. Press Esc to cancel. The switch is off by default. Pi saves it in `auto-response.json` in the Pi agent directory.

If OpenAI Codex returns `Codex error: Request blocked.`, Pi sends the last user prompt again, followed by a blank line, `Error: Codex error: Request blocked.` and `WTF` on the next line. Pi permits up to 99 retries per run. These retries do not start new `/repeat` iterations. It skips the retry if another continuation or message is pending. The retry does not undo prior tool actions.

## Session bookmarks

Run `/session-bookmarks` to open the bookmark list. Type to filter by label
or workspace. Press **Enter** to resume, **Ctrl+I** to add the current session,
**Ctrl+P** for details, **Ctrl+R** to rename the bookmark, **Ctrl+D** to remove
it, or **F1** for help.

Bookmarks have their own store. Renaming or removing one does not change
the session log or the `/resume` index.

## Conversation readiness

Use `/readiness` to see which operations prevent the next automated prompt. The package loads `extensions/readiness.ts`. If you load individual extensions, include this file for the common check.

The readiness handler must call `check.claim()` before it starts work. It must use the returned function to reply before the event returns. A missing decision after a claim, a denial or more than one decision stops submission. The client releases unused reservations. Without a handler or a `/readiness` command, a standalone source uses its local checks. Pi cannot detect a handler that delays its claim and does not register the command.

Repeat, traversal, scheduled prompts, the optional work queue and context follow-ups wait until Main is idle. Main must have no pending input or compaction. There must be no initial public response, automatic exchange or post awaiting delivery to Main. A post can go to Main while an automated prompt waits.

Private conversations, participant compaction, background response retries, paused participants and drafts that need approval do not block the next prompt. If a retry produces a post for Main, the delivery rule applies.

The status line shows the reason for a wait. After 30 minutes, Pi gives a warning and continues to wait. Use `/readiness warn 10` to change the interval to 10 minutes on the current branch. This setting does not change request timeouts.

If Pi cannot confirm an operation, it keeps the record. To remove a stale record, use `/readiness`, select the record and confirm. **Check the chat first.** This action does not cancel the operation. Another prompt can start.

## Scheduled prompts for Main

Run `/scheduler` in an interactive chat. Select **Add scheduled prompt**. Enter a name and a plain text prompt. Select the time, set the run limit and check the next run before you confirm. Main can use tools. Each run can cost money. Close the menu to allow dispatch.

- **Once** uses a future local date and time (`YYYY-MM-DD HH:MM`). **Every N minutes** and **Every N hours** start one interval after you set or resume the schedule.
- **Daily**, **Weekly** and **Monthly** use local time (`HH:MM`). Pi skips a date or time that does not exist and uses the first occurrence of a repeated local time.
- **Custom cron** accepts five numeric fields: minute, hour, day of month, month and weekday. Use `*`, lists, ranges and steps. Sunday is 0 or 7. For example, `0 9 * * 1-5` runs at 09:00 on weekdays. If you restrict both day fields without a wildcard, either can match.
- For recurring prompts, select **Set number of runs** (1–10,000) or **Until paused**. A dispatch attempt counts as one run, even if Main does not complete it. Pi does not retry a failed attempt automatically.

### Delegate schedule management

In `/scheduler`, select **Main model permissions**. Each permission applies to this chat only. All six start off. Only the operator can change them. **Reset permissions** turns them all off but does not stop active schedules.

| Permission | What Main can do with `manage_schedules` |
|---|---|
| View | List schedules and IDs. Inspect a schedule, including its full prompt. |
| Create | Create a paused schedule. Recurring schedules require a run count or `unlimited`. |
| Enable | Start a paused schedule from either author without resetting its run count. |
| Disable | Pause future runs and cancel pending runs. A run in progress continues. |
| Edit | Replace a paused schedule from either author. This sets a new run limit and clears missed runs. The schedule stays paused. |
| Delete | Remove an unlocked schedule from either author, even if it is active. This removes pending and missed runs. |

For proposals only, enable **Create**. Review **View prompt** before you select **Resume**. Without **View**, Main can use an ID from a creation result or an ID you supply. **Pause and lock** prevents Main from changing that schedule, including enabling or deleting it. **Unlock** leaves it paused. **Change history** records the last 100 changes and who made them.

### Run status

**Failed to start** means Pi rejected the send before Main started. Select **Retry failed start** and confirm to queue one manual retry. The retry does not use another scheduled run. Execution history keeps the failed attempt and records the retry separately. **Start unconfirmed** means the scheduler could not verify that Main started. Check the chat before you send the prompt again. A second submission can duplicate work. Pi does not offer a retry for an unconfirmed start. Future scheduled runs continue according to the schedule.

Select a schedule to **View prompt**, **Pause**, **Resume**, **Edit schedule** or **Delete schedule**. Editing replaces the schedule and resets its limit. **Execution history** shows the last 100 dispatch attempts for this chat. The status line shows the next run or pending work.

Pi sends one prompt at a time. The scheduler checks conversation readiness. It also waits for repeat runs, open dialogs and editor drafts. If several times pass while Pi waits, it sends one prompt per schedule. It does not start a background process. Only the open chat can run its schedules.

When you reopen the chat, select **Review missed runs**. Select **Run missed prompt once** to approve one run or **Dismiss missed runs** to skip them. Future runs continue at their scheduled times. Pi does not replay missed runs automatically. Schedule names, prompt text and history are stored locally in the agent directory under `scheduler/`, separate from the chat transcript. A submitted prompt becomes a normal Main message.

## Automatic compaction for Main

Open `/auto-compact` in the interactive terminal. The menu shows current context use and the effective threshold. Select **This session**, **This project** (the working directory) or **All projects**. Select **Set percentage** and enter an integer from 1 to 100, or select **Off** to stop threshold compaction. **Inherit** removes the selected override. **Use built-in 35%** removes the global override. Pi checks the scopes in this order: session, project, all projects, built-in. Settings in the agent directory under `auto-compact/` survive reload and restart.

Pi checks Main when a run finishes. **Mid-turn compaction** is **Off** by default. To add a check after tool results and before Main continues, select a scope, then **Mid-turn compaction** → **On**. This option inherits independently of the percentage. If the effective threshold is **Off**, neither check starts compaction. Mid-turn compaction uses the Main model to summarize earlier context and keeps the latest tool request and results together. It does not interrupt a running tool or streaming response. It can also compact at a native threshold check if usage has reached the selected percentage. The extension cancels earlier native threshold requests. Keep Pi's native **Auto-compact** enabled for overflow recovery. **Off** does not stop overflow recovery, idle compaction or manual requests. **Compact now** is a manual request. Automatic threshold requests do not start participant compaction. Summary requests can incur charges.

## Idle compaction

`/idle-compaction` works with Main alone. It does not require `/participants`. The package includes `extensions/idle-compaction.ts`. You can also load this file as a standalone Pi extension.

**Compact after inactivity** is off by default. Set it to **On** for this Pi session only. Pi keeps the settings when you reload or resume the session. Other sessions have their own settings. To compact only Main when `/participants` is installed, set **Include participants** to **Off** (default: **On**).

After 30 minutes without requests, Pi checks Main and each included participant’s public and private histories separately. Pi requests a summary only if the history uses at least 20% of its context window. You can change both limits. Pi skips paused participants and histories with unknown context use. It does not start if messages are pending. The timer runs once per idle period. A new request restarts the wait when work ends. Summaries can incur provider charges. This setting does not change **Compact on /compact** or the normal context limits.

## Participant status and diagnostics

Press **Alt+S** to hide the visible **Participant Status Panel** (round display and activity widget). If the panel is not visible, press **Alt+S** to show the latest available status, even when all participants are idle. The shortcut has no effect when no participants are connected.

Use **/participants → Participant Status Panel (Alt+S)** to select **Shown**, **Hidden**, or **Automatic**. Pi saves the selection for this session across reloads and session switches. **Automatic** uses the **Participant status** setting below. Hiding the panel does not stop work or suppress failure notifications.

Use `/participants status` to see the last response, compaction result, publication result and current work for each participant. Only `consumed` confirms that Pi consumed the input. `tracking-ended` means that tracking stopped without a known result. The activity panel updates when the state changes. Its clock runs only while it tracks work. **Blocks automated prompts** means that the next automated prompt must wait. **Background** means that this operation does not prevent the next prompt. **Publication pending** shows elapsed time only. The post can still be in the local queue. Other operations show elapsed time, inactivity time, time left if a limit applies, and retries if any. **Pending input IDs** counts input IDs, not requests or publications. The compact panel omits zero counts. `?` means unknown. `expired` means that the time limit was reached.

Use `/diagnostics actor=C operation=publication` to check a post. `local-queue` means the extension queued the post. `awaiting-outcome` means Pi supplied a receipt with a pending result. Only `consumed` confirms that Pi consumed the input. Pi can also report `handled`, `withdrawn`, `rejected` or `replaced`. `tracking-ended` and the older `complete` record do not confirm delivery. `cancelled` can mean that the extension stopped tracking a post when it replaced the queue.

In **Session settings → Conversation → Participant status**, select **Connected** (default) or **Activity or failure**. In **Session settings → Resource limits**, set **Diagnostic history (days)** and **Diagnostic storage (MB)**. The defaults are 30 days and 100 MB for each saved Pi session. Pi deletes the oldest events first. It stores metadata in a separate `native-participants/*.diagnostics.sqlite` file. It does not store prompts, tool arguments, private text, credentials or raw error messages in this file.

Use `/diagnostics` to see up to 100 events, newest first. Combine filters as necessary:

- `/diagnostics actor=A operation=response failure=failed` shows failed public responses. When Pi records the SDK call, use `attemptId` to find the same call in the session usage note or `narada:participant-usage-missing` entry. Each retry has a different ID. Older records do not have this ID.
- `/diagnostics actor=A operation=compaction failure=failed` shows failed attempts and their categories.
- `/diagnostics actor=C operation=compaction failure=timeout` shows inactivity timeouts. `failure=request-timeout` identifies a timeout reported by the request, not the inactivity timer.
- `/diagnostics from=2026-12-30T18:00:00Z to=2026-12-30T19:00:00Z` selects a UTC interval.
- `/diagnostics cycle=PLAN-ID prompt=3` selects the third step of a plan. Replace `PLAN-ID` with the ID from the diagnostic record.

`unknown` means that Pi could not classify the error. Reset records show the cause, count and time interval. If storage fails, Pi warns you and tries again in the background. The buffer holds 1,024 waiting events. Check `/participants status` for dropped events. Diagnostic records do not restart work.

## Participant token usage

After each public exchange, Pi shows uncached input, cached input and output for each participant and the combined turn. The extension processes overlapping exchanges in order. Cache writes count as uncached input. The cache hit rate is the fraction of input served from cache. Only `/participants usage` shows `Last request`. It shows the input and output of the last participant call as a fraction of the model's capacity. It does not predict the size of the next request. Main uses Pi's current context estimate. `Unknown` means that no count was available. `Partial` means that some calls had no count.

Each participant keeps its identity when you change its name, remove another participant or use `/reload`. A new connection gets a new identity. The report marks earlier connections as `previous`. Older usage records without an identity show `[?]`. Each participant has a separate public cache key. All public calls use the same cache retention setting, including calls that read files. The provider can cache file contents. Private calls always request no retention. A retention setting does not guarantee cache hits.

Pi 1.10 uses the same native usage records for `/participants usage`, `/session` and the footer. These records include silent replies and both calls for a file read. Turn displays do not affect the counts. `/participants usage` shows Main and participant calls only. `/session` can also include other work, such as compaction. Counts depend on the data the provider returns. Private counts appear separately in `/participants usage` for the current connection only. Pi does not save them or add them to `/session`.

## Participant management

To require a reply, select `/participants` → participant → **Settings** → **Conversation** → **Require response** → **On**. This removes the `silent` tool from public turns. In plain text mode, an empty reply is invalid. The default is **Off**. **Invalid response** controls retries. Publication permissions, scheduling and private messages do not change. A provider failure can still prevent a reply.

**Main is the native Pi conversation.** Run `/reload`. Use `/participants` to open the list. Press Tab to add a participant. You can also use `/participants connect` to select a model or specify up to ten models. For example:

```text
/participants connect openai-codex/gpt-6-sol
```

Confirm the provider. Continue to type in the normal Pi editor. O identifies native user input, not the sender. P is the existing Pi assistant. T identifies the text that Pi renders for tools. Each participant keeps its ID (A through J) until removal or disconnect. If you remove A, B and C keep their IDs, including after `/reload`. The next participant gets the first free ID (A in this example) and goes to the end of the list.

| Pi command | Action |
| --- | --- |
| `/participants` or `/participants list` | Type to filter. Use ↑ and ↓ to move, Enter to open the selected item, Tab to add, Ctrl+R to rename, Ctrl+D to remove, F1 for help and Esc to close. |
| `/dm` or `/dm Luna` | Select a connected participant or open the private editor by name or ID. Do not put the message on the command line. |
| `/participants add [provider/model]` | Add one participant. If you omit the model, Pi asks you to select one. |
| `/participants remove A` | Remove A after confirmation. Removing the last participant disconnects the list. |
| `/participants status` | Show management access, each model, its publication mode, any pending draft and the last run result. |
| `/participants settings` | Open **Default settings** for participants in this session. |
| `/participants session-settings` | Change scheduling, reply limits, address recognition and session limits. |
| `/participants settings A` | Open **Settings** for participant A. |
| `/participants usage` | Show session totals, cache statistics, Main context use and the last request size for each participant. |
| `/participants name A Luna` | Name participant A. Use `/participants name A -` to remove the name. |
| `/participants management` | Select the operations that Main can perform in this chat. |
| `/participants management instructions on` | Let Main change public instructions for individual participants. |
| `/participants management on` | Restore the old permission set only. This does not permit instruction changes. |
| `/participants management off` | Remove the main model's management access. |
| `/participants publication A allow` | Publish replies automatically. This is the default on each connection. |
| `/participants publication A approve` | Require review before each post. |
| `/participants review A` | Select Keep pending, Publish or Discard. Esc keeps the draft. |
| `/participants publication A deny` | Discard new proposals. This does **not** stop provider requests. |
| `/participants delivery show` | Show delivery rules for side participants. |
| `/participants delivery deny P A` | Stop future delivery of P's replies to A. Use `allow` or `reset` to reverse this. |
| `/participants delivery deny T A` | Stop future delivery of rendered tool text to A. This does not remove earlier deliveries. |
| `/participants context A exclude T` | Omit new tool rows from A's provider requests. |
| `/participants context A show` | Show the Pi session mode and excluded authors. |
| `/participants clear-memory A` | Confirm to clear A’s public and private session memory. |
| `/participants context A exclude P` | Omit P's replies from A's model requests. Use `include P` to reverse this. |
| `/participants context A reset` | Clear exclusions for new messages. |
| `/participants pause A` | Pause A only. Cancel A's requests. Keep A's settings and drafts. |
| `/participants resume A` | Resume A for new messages only. |
| `/participants abandon ID` | After review, close an interrupted run without repeating it. |
| `/participants disconnect` | Confirm to stop recording and clear pending drafts and file permissions. |

Select **Add participant**, then select a provider. In **Select model**, type part of the model ID to search. Use ↑ and ↓ to select a match. Press Enter to confirm or Esc to return to the provider list. Check the sharing notice and confirm. Enter a name or press Enter or Esc to keep the saved name or default ID. The list opens again after each addition.

You can change the list while Main works. Pi asks for confirmation before it replaces an active participant conversation. If you confirm, Main continues. Neither list receives the unfinished exchange. Sharing starts with the next operator prompt. If you cancel, the current conversation continues. Finish participant requests and review pending drafts before you replace the list.

**Interrupt.** Press Esc in the main editor to interrupt Main and all participants. Pi cancels pending participant turns and stops a shared repeat. This does not change saved pause settings. To stop only B, use `/participants pause B`. With the local [withdrawal patch](patches/pi-submission-withdrawal.patch), Pi also removes the affected participants’ pending posts from Main’s queue. This cannot retract messages already taken for processing. Pi treats a participant’s standalone echo of the internal `Turn complete.` marker as silence.

**Dashboard.** Open `/participants`. The list shows activity, publication, file access, tool results and automatic Main replies. On a narrow terminal, select a participant to see the details. **Never** stops publication, not requests. To stop requests for one participant, select that participant, then select **Pause participant**. To start requests again, select **Resume participant**. Pi keeps each participant's pause state after reload or restart. If an older session had a global pause, Pi keeps each saved participant paused. Pi continues to record eligible messages. When you resume, Pi does not send missed messages. Providers can charge for work they did before cancellation.

**Delivery limit.** The [local Pi source patches](test/participant-pi-queue-request.md) let the extension verify the author of a public post. If you block delivery from A to B or exclude A from B’s context, B cannot receive that post directly. With permission, B sees one copy with author A. On unpatched Pi, the extension withholds all unverified extension input from participants with peer restrictions. This can include permitted posts and editor input after compaction. An ordinary interactive question can still reach B. This rule applies to sequential and parallel requests. Main can still quote a post in a reply. To keep a post out of Main, set publication to **Never** or require approval and discard the draft.

**Permissions.** Select **Permissions**. Use ↑ and ↓ to select a participant. Use ← and → to select a permission. Press Enter to change it. Press Esc to return. These controls use the same settings as the participant menus. The controls below the table can restrict access for all current participants. Check the names before you confirm. A bulk change does not change the defaults for new participants. **Off** for tool results does not block tool previews. Use **Message sharing** to block the tool source.

**Before you change the list:** Wait for active requests to finish and review pending drafts. Adding or removing a participant starts a new public history. Pending messages stay in the old log. Remaining participants keep their IDs, names, permissions, publication modes and rules for remaining sources. Pause stays in effect. A new participant uses the session defaults and starts without file access. Delivery to and from new participants is allowed by default. Check the rules before the next prompt.

When connected, select a participant and select **Rename**. Use a unique name of 1–32 characters. Start with a letter. You can also use digits, underscores and hyphens. Pi saves names for this session and model order. All side models receive the names. New posts show the name and ID, for example `Luna [A]`. Use the current IDs in commands. Select **Reset name** to remove a name.

Select a participant to change file access, publication, future deliveries or context. **Review draft** appears only if a draft is pending. Esc keeps the draft in the menu and in `/participants review A`. Changing publication mode with pending drafts requires confirmation. Main cannot discard drafts through a delegated publication change or disconnect. Select **Status** at the top level to check the connection. After a change, the participant menu shows the new values. Select Back to return to the list.

### Participant settings

For `/repeat-cycle` with several participants, see the [joint configuration and progress inventory](REPEAT-PARTICIPANTS.md). It includes a five-actor example, known inconsistencies and a reproduction matrix.

**Main receives published posts as user text.** In the standard Pi terminal, the extension sends a custom message, not an editor submission. Other extensions that monitor only the `input` event do not receive these posts. The same address and round rules apply to typed text and public posts. Main can start a paid turn or use tools. If Main is busy, Pi uses the steering queue. During compaction the extension holds posts and ordinary editor submissions in a local queue unless Pi provides its own compaction queue. After compaction ends or is cancelled, the local queue waits until Pi reports that it is idle. If another turn starts first, the queue can wait until that turn ends. If the extension still holds input when you try to change branches, Pi cancels the branch change. Wait for the queued input to finish. Then select the branch again. Pi keeps follow-ups in a separate queue. A later follow-up can reach Main first. If order matters, wait until compaction and pending submissions finish before you send a follow-up. Select **Publication → Require approval** or **Never** to prevent automatic submission. Pi asks for confirmation before it restores a connection saved before native submission.

**The scheduler counts calls, not posts.** With one participant and the default automatic publication setting, a side round alternates with a Main-only turn. For example, if Luna stays silent after your first question, Main answers the next question alone. The same rule applies if Luna publishes an answer. At the limit, Pi blocks a recognized direct address and shows a notice. It does not send the question to Main. If you tell Main to stay silent and Pi cannot identify the participant, Pi also blocks the message. The next eligible input can start a new side round. No reset command is necessary.

The scheduler counts a call before the provider returns. Silence, failure or cancellation cannot change that decision. Each additional automatic call in the same round adds one Main-only turn at the end of the cycle. This prevents a group of automatic replies from starting an endless sequence. Calls that require approval or cannot publish do not use the automatic limit. At approval, Pi checks the current delivery and visibility rules before it sends the draft.

Use `/participants auto-reply A on` to let A respond in additional rounds. The default is `off`. This setting does not enable other participants. A direct address from Main permits one reply from the recipient. The shared limit, pause state and permissions still apply. These settings do not limit Main calls.

**Peer messages.** In `/participants`, open **Default settings → Conversation**. To change one participant, open that participant’s **Settings → Conversation**. Select **Inherit default** to remove an override.

- **Default recipients** applies to the sender. Select **Main and peers** (default), **Main only** or **Peers only**. A structured recipient takes priority over an address in the text. If the sender does not specify a recipient, the default applies.
- **Explicit peer addressing overrides auto-reply** is on by default. A direct address from another participant permits one reply. Turn this off for the recipient to apply the normal auto-reply rule.
- **Peer exchanges block conversation progress** is off by default. Turn it on for the recipient to make automated prompts wait for the peer exchange.
- **Peer messages in Main** is **Hidden** by default. The operator sees a notice. Main does not receive the message. **Context only** adds the text without starting a Main turn. **Start Main** permits a new turn or steering. The more restrictive setting of the sender and recipient applies. A normal broadcast to Main and peers is not a hidden peer message.

These controls apply to delivery, not to quotations. A participant can repeat information in a later public post.

**Round status.** The line above the editor shows the active participant, elapsed time, queued participants and remaining automatic replies. Each participant can run more than once. The line shows the latest state for each participant. **All participants silent** means every scheduled turn ended without a reply by choice. A timeout, failure, cancellation or draft has a separate status. **Round complete** means the scheduler has finished. **Main replying** means another answer is in progress. **No extra side round** means the scheduler did not request another side round. The line stays until the next round or disconnect. It is not part of the transcript or model input.

**Public response recovery.** If a response times out or the provider reports an error, the participant can make one more request in the background. This request uses the original input. It can incur a charge. A format correction has a separate limit. A late response from an expired request cannot create a post or a draft.

**Participant compaction.** The router applies the publication policy before it starts a threshold summary. Other participants and the repeat sequence can continue. After compaction, the participant receives the permitted pending messages in one request. If the original request exceeded the context limit, this request also includes the interrupted input. A second overflow pauses that participant.

If compaction fails twice, use `/participants resume A` (replace `A` with the participant slot). You can retry compaction, keep the existing context or start with a new context. The participant does not receive messages sent during a pause. Reload and restart discard pending work.

**Reasoning and output budgets.** In a participant’s **Settings → Resource limits**, set **Reasoning tokens per call** to a positive value for OpenRouter reasoning models that use the chat completions API. Pi requests this budget instead of the thinking level. For example, 16,000 reasoning tokens and 9,999 output tokens give a combined limit of 25,999 tokens per call. Pi reduces the reasoning allowance first if the model limit is lower. The provider can adjust the split. A larger combined limit can increase cost. Set the reasoning budget to 0 (default) to keep the original combined output limit and thinking level. Other providers keep their existing settings.

The progress display shows the last call's combined output. When the provider reports a positive reasoning count, Pi also shows **Thinking** and **Reply/tools**. The latter includes generated tool arguments, not file contents returned by tools. **Split unknown** means Pi cannot verify the breakdown. Usage totals count reasoning only once.

**Output limit reports.** If a public participant reaches the output limit, Pi saves the available visible text in a separate `.txt` file in `~/.pi/agent/native-participants/reports/`. If no visible text is available, the report says so. Pi excludes hidden reasoning and unrelated tool arguments. Pi publishes a short notice with the full path, not the report contents. Participants with file access can decide whether to read it. Normal delivery and read limits apply. In approval mode, you can review the text before Pi saves the report and publishes the path. Pi does not save denied or discarded drafts. Reports stay on disk until you delete them.

**Public call diagnostics.** For example, `Deepseek [C] Output limit reached · Report path published [4000/4000 out]` shows the output tokens used and the effective limit for the last call, not the total for the round. `?` means the provider did not report usage. If the provider does not accept a limit, only the count appears. The public usage record (or the missing-usage entry) includes the stop reason, a failure category if applicable, the HTTP status when available, and recognized error codes. For an error, `transportCode` gives a recognized transport code or a fixed category. `streamEnd` is `before_completion` only if Pi reports that the stream closed before the terminal event. Otherwise it is `unknown`. A socket error alone does not confirm an early end. For failed public responses, the usage note and SQLite history can include up to four SDK diagnostics. Pi keeps only known diagnostic types, error names and codes, transport settings, stream phase, event flag, request size and HTTP status. A transport failure before fallback does not identify the final cause. Pi does not copy raw error text, stacks, URLs, bodies or headers into these diagnostics. Private calls do not write these diagnostics.

**Participant execution** defaults to **Sequential**. Participants run one at a time. Pi does not send a second, attributed copy of a post to other participants. To start requests together, open `/participants` → **Session settings** → **Conversation** → **Participant execution** → **Parallel**. After Main replies, each available participant can start its next turn immediately. A busy participant processes its own turns in order. For example, A can answer Main again while B still works on the first turn. Pi checks delivery permissions again before each queued request starts. The side-turn limit, priority, delivery rules and context exclusions still apply. When a user message starts a side round, participants receive it as O, subject to the delivery and context rules for O. The public session keeps a neutral completion message instead of the routing decision. A public post can trigger the same authorized file tools as typed input. If a saved connection has file access but no record of consent for posts, Pi asks for confirmation before it restores the connection. If you decline, participants stay disconnected. Pi does not change the saved settings. Parallel requests can reach provider rate limits sooner.

Pi submits a post when it is published. It does not wait for the other participants. The old `replyTiming` setting has no effect. For delivery to Main, Pi sends only the message text to the model. Pi does not execute participant text as local commands. While connected, Pi sends slash text that reaches the participant input handler literally, without expanding skills or prompt templates. Local commands that Pi handles before the input handler remain operator controls.

For three rounds, open `/participants` → **Session settings** → **Conversation** → **Auto-reply limit per exchange** → **Edit**. Enter `3`. With auto-reply on for Luna, one prompt can produce this sequence:

```text
Main → Luna → Main → Luna → Main → Luna → Main
```

The default limit is `1`. This allows the initial side round only. The limit controls continuation of the exchange, not submission of individual posts. Participants share the limit.

**Round display.** A new typed question starts at `Round 1` when participants can run. The number increases when a published reply continues the exchange. If no participant publishes, the next exchange starts at `Round 1`. Each scheduled repeat step starts a new exchange at `Round 1`. For ordinary input, the displayed number does not reset the shared safety limit. The number of automatic side rounds available is a limit, not a promise that another round will start.

Select **Effective settings and permissions** to check which rules apply to a participant. This view shows delivery blocks, context exclusions, tool result sharing, cache policy, and model limits. The menu stays in the current settings group after a change. Back returns to the parent page. The direct settings command makes one change and closes.

Open `/participants`, select a participant, then select **Instructions**. **Inherited** uses the current session default. **Edit** opens the existing text in a multiline editor. Press Shift+Enter for a new line, Enter to save **Custom** instructions (up to 4,000 characters), or Esc to cancel. For long text, select **View full instructions** and scroll with ↑ and ↓.

**Clear** sets the participant to **None**. The participant then ignores the session instructions, even if they change. **Use session default** restores **Inherited**. Edit the session instructions in **Default settings → Conversation → Instructions**. These instructions do not apply to private messages. `/participants status` and `manage_participants status` show the full effective text and its source. Main needs **View participant configuration** to read these instructions. It needs a separate permission to change them. Do not put secrets in this field.

Use **Session settings** for controls that apply to the entire session. Use **Default settings** to change inherited values. **Default settings** and each participant's **Settings** have the same groups. The individual menu also has shortcuts for instructions, file limits and compaction. Resetting one group of settings does not reset the other scope. **Built-in** and **Session** show their source. A participant uses **Inherited** values unless you select an **Override**. Select **Inherit default** for one field or **Reset settings** for all fields at that level. Review pending drafts and wait for requests to finish before changes. Changes apply to the next request. Session defaults, including additional instructions, are plaintext in a session-specific `.settings.json` file in `native-participants/`. Overrides stay with a member across list edits, `/reload` and restarts in the same session. Removal or disconnect clears them. Settings do not grant file or management access. **Restrictions** lists fixed rules.

| Group | Controls and limits |
|---|---|
| Conversation (session) | Auto-reply limit per exchange: 1–9,999 (default 1). The same limit applies to each repeat prompt. High limits can increase model costs; side turns 1–32 or 0 for automatic; least recently served or list order; recognize names and @slots, @ prefixes only or @slots only. |
| Conversation (participant) | Additional side rounds, direct addressing, structured or plain text, discard or retry once, 1–10 drafts. A retry cannot repeat a file read. |
| Context and caching | Cache retention: provider default, none, short or long. Pi 1.10.0 uses the same cache key policy for short, long and provider default on Codex. The Codex participant menu shows only provider default and none. |
| Model settings | Provider default, low, medium or high reasoning effort on supported OpenAI-compatible reasoning models. |
| Resource limits (participant) | Output 1–131,072 tokens per call (default 4,000). The participant menu shows model limits, including the 16-token minimum for OpenAI Responses and Codex, and identifies unsupported overrides; public response inactivity and private request deadlines 1–600 seconds (defaults 600 and 120 respectively); 0–8 reads per request and 1–2,000 lines per read. |
| Compaction (participant) | Compaction inactivity: 1–600 seconds (default 600). New summary output resets this timer. The response timer does not run during compaction. |
| Resource limits (session) | Render wait 0–2,000 ms (default 150); 1–10 participants; 1–32 nickname characters. A smaller name limit applies to new names. |

**Participant compaction.** In `/participants`, select a participant, then **Compaction**. **Compact now** asks Pi to summarize that participant’s public and private histories separately. Pi skips empty, short or busy sessions. **Compact on /compact** is off by default. When on, it runs after successful manual compaction of Main, not after automatic compaction. Pi also reports extension-initiated compaction as manual. The participant extension excludes automatic requests from `/auto-compact` and `/idle-compaction`. Main instructions and summaries are not forwarded. **Compact on threshold** defaults to 35%. Select **Edit** and enter 1–100. Pi checks each session independently on participant turns. Overflow recovery remains active. Compaction can incur provider charges.

Each participant has its own in-memory Pi session. A Main-only turn does not start a participant request. If Main completes the turn, the next eligible public request includes the permitted input as history, not as a new question. A blocked direct question does not enter this history. A memory reset also removes inputs that are waiting for the next request. Pi keeps permitted inputs and tool evidence. It replaces the last public routing decision with a completion marker before automatic compaction. A participant can lose its own published text if the scheduler does not deliver that text as a later input. Private replies stay in a separate session. It does not import the Main transcript or replay the participant journal. When you confirm a new connection, you agree to local plaintext storage of permitted public inputs. Each participant has a separate file for the session. On restart or reload, the next public request can include inputs from the selected branch as history. This does not start a request. Pi does not save private messages, unpublished drafts, tool results or unverified extension input in these files. A saved connection without this consent does not enable storage. Disconnect or replace the list to remove this memory. A new exclusion or delivery denial clears the recipient’s public session. A restriction on O also clears the private session. Changes to the system prompt, thinking level or tool definitions keep the conversation unless access restrictions require a reset. After a cancellation, provider error or invalid response, Pi resumes from the last completed turn. It does not restore a revoked session. Pi uses its own summary settings for compaction. Public usage includes summary costs. Private usage stays in memory.

**Clear memory.** Finish active requests and review pending drafts. Run `/participants clear-memory A` and confirm. Replace `A` with the connected participant ID. This does not change permissions or delete Main history, public logs or provider records. The command clears current session memory and the selected participant’s local public memory file. It does not delete saved connection settings.

**Public session memory.** The participant can use permitted tool previews, shared results and file contents in later replies. Each new file read still requires a new operator request, current permission and an available read budget. Blocking a source or excluding it from context clears public session memory. The menu asks for confirmation first. Direct commands apply immediately. Repeating the same restriction does not clear memory again. Changes to tool result sharing clear only public session memory. Revoking file access or decreasing a file limit clears both public and private memory. A reset cannot recall data sent to a provider or remove published messages.

**Temporary sessions.** Only a format retry starts with an empty temporary session. Pi disposes of that session after the request. It does not copy the temporary transcript into normal memory. Publication rules still apply to public replies.

For Codex, `/participants usage` compares the latest two prepared public requests for each participant in this connection. It checks the cache key, endpoint and request settings, and compares serialized input in 256-byte blocks up to 64 KiB. The matching byte count is a lower bound, not a token count. Only the provider can report cached tokens. Pi keeps the comparison hashes in memory only. The public usage note records whether this is the first request or, for later requests, the key and configuration comparison, input equality, matching byte count and the number of previous input items that still match from the start. The note identifies the session type (`session` or `temporary`), the number of new rows and the request phase. Prepared-input comparisons use the last completed provider response, not a failed response. Changes to instructions and tools are flagged separately. Reload clears the comparison baseline. Private requests do not participate.

**Cache tests.** `pnpm test:participant-cache SESSION.jsonl A` checks recorded public usage. It does not contact the provider. It reports totals for up to 20 recent turns, including retries and unknowns. Temporary sessions do not count as comparable follow-ups. Run `node --import tsx --test test/participant-session.test.mjs` for offline tests. `node --import tsx test/participant-session-probe.mjs --live` makes four billable synthetic requests to Luna with a simulated reader and sample tool output. It cannot read local files. For a live router test, run `PI_LIVE_PARTICIPANT_PROBE=luna node --import tsx --test --test-name-pattern='live Luna router' test/native-participants.test.mjs` in Bash. This test sends four public and two private synthetic prompts to Luna. Provider calls incur charges. The test uses a separate connection, blocks file reads and checks recall, isolation and cache key stability. Cache hits depend on the provider.

**Share tool results (off by default).** This setting shares command output, test results and file changes. It does not give permission to use tools. Select **Default settings → Context and caching → Share tool results → on** for current and future participants that use the session default. To share only available previews with one participant, select that participant → **Settings → Context and caching → Share tool results → off**. The setting applies to any model or slot. Select **on demand** to list available result indexes instead of sending the results automatically. The participant can call `shared_results` once per public turn to get the eligible results for this exchange. This adds one provider call and can increase cost. It does not execute a command or read a file. No lookup is available in private requests. Existing **on** settings continue to send results automatically. For each ordinary public exchange, Pi can share up to four recent built-in `bash`, `edit` or `write` results in the current request. Each result identifies its tool message by index. When the exchange ends, the router discards its lookup data. Results already sent remain in the participant’s Pi session. The previews or placeholders stay unchanged. These include command or path (up to 1,200 characters), tool status and text with edit diff when available (up to 4,000 characters per result, plus omission markers). T delivery and exclusions apply. The participant journal stores the preview or a placeholder, not the extra text. Provider requests and replies can expose secrets. This setting does not let a participant execute commands.

The list shows the publication mode and pending draft count for each participant. Type to search participant names, models, commands, setting groups, settings and option values. Search ignores case. Type `limi` to find **Resource limits** or `session limi` to narrow the results to session settings. For example, type `parallel` and press Enter to open **Session settings › Conversation › Participant execution**. Select **Parallel** to change the setting. You can also type to filter a submenu. Esc returns to the previous menu with its search and selection intact. Each command result shows its menu path. For example, type `Luna thinking` to find **Luna [B] › Settings › Model settings › Thinking level**. Press Enter to open the result. Use Backspace to delete text. In **Status**, scroll with ↑ and ↓. Press Enter or Esc to return to the list. In **Usage**, select **Back**. **Main model permissions** controls whether Main can manage participants.

Select a participant to open its menu. The title shows the participant and menu path. Select **Publication: Automatic** to see **Automatic**, **Require approval** and **Blocked**. The current choice appears first. Blocking posts does not stop requests.

**Warning:** Do not rely on `delivery deny A B` to keep A’s public posts from B. Pi treats a public post as user input (O). B can receive the text and retain it in later requests even when the A-to-B rule says `deny`. Do not publish sensitive text.

Open **Message sharing** and select a source. **Delivery** controls which new messages reach the participant. **Model context** controls whether its requests can include those messages. Both must permit the source. **Clear all context exclusions** does not change delivery rules. To control full tool output, use **Settings → Context and caching → Share tool results**.

**File access (off by default).** Open `/participants`, select a participant, then select **File access: Off → On**. Check the provider and confirm. Select **File access: On → Off** and confirm to revoke access. Use `/participants status` to check each participant. If access is unavailable, activate Pi’s built-in `read` tool. If the read limit is zero, set **File access → File limits → File reads per request** to 1 or more. A limit does not grant permission. **Share tool results** does not grant permission either. Main can grant or revoke access without another confirmation only if you enable **Modify file access**. A name in a message does not grant access. The same participant keeps permission after `/reload`, a restart, a rename or a change to another participant. Removing the participant, disconnecting or losing the built-in reader clears permission. A new participant starts without permission, even if it uses the same name, model or slot. Permission applies only to the original session and working directory.

By default, a participant with permission can read one text file per new operator request in Main or `/dm`. Give the exact path. This uses Pi's built-in `read` and Main's working directory. Main must have the built-in reader active. **The reader runs as your OS account and does not run other extensions' permission hooks.** This includes absolute paths outside the project. Do not enable it if you rely on those hooks or do not trust the provider with local files. There is no write or shell access. The provider can receive file text in later calls in the same session. Pi does not write the file result to the participant journal or the T preview stream. A participant can quote the text in a reply. Revocation cannot recall sent data.

### Delegate participant management

Open `/participants` → **Main model permissions**. Select a row to switch it on or off. All 22 switches start off. Only the operator can change them. Each switch applies to all current and future participants in this chat. Main selects one participant for each individual change. Side participants do not get `manage_participants`.

To let Main read and edit public instructions only, select **Reset permissions**, then enable **View participant configuration** and **Edit participant instructions**. Or use these operator commands:

```text
/participants management off
/participants management view on
/participants management instructions on
```

Main can use `manage_participants` with `permissions` to check its grants and `instructions A set Check the proof independently.` to change A's instructions. `append` adds text to the effective instructions, `clear` selects **None**, and `inherit` restores the session default. None of these operations changes private instructions.

Use `/participants management KEY on|off` for one switch. The table shows the keys and Main's tool commands. Replace `A` with the participant ID.

| Key | Tool command or effect |
|---|---|
| `view` | `status`, `instructions A show`, `settings A show`, `delivery show`, `context A show`. Also permits inspection of defaults and session settings. |
| `instructions`, `default-instructions` | `instructions A set TEXT` or `instructions default set TEXT`, respectively. |
| `name`, `pause`, `resume` | `name A Luna`, `pause A`, `resume A`. |
| `add`, `remove`, `replace` | `add provider/model`, `remove A`, `replace A provider/model`. Removing the last participant also requires `disconnect`. |
| `publication`, `delivery`, `context` | `publication A approve`, `delivery deny T A`, `context A exclude P`. Context also covers tool sharing and cache settings. |
| `conversation`, `model`, `resources`, `compaction` | Change one field in the corresponding group. Examples: `settings A direct off`, `settings A thinking low`, `settings A output 3000`, `settings A compactThreshold 40`. Use `inherit` instead of a value to reset the field. |
| `files` | `files A read` or `files A off`. File limits are resource settings. They do not grant access. |
| `session`, `defaults` | `settings session members 4` or `settings default output 3000`. Default settings affect participants that inherit them. Neither permission includes instructions. |
| `compact`, `clear-memory`, `disconnect` | `compact A`, `clear-memory A`, `disconnect`. Compaction and memory deletion affect both public and private memory. |

**Check the effects before you delegate.** Main can perform permitted operations without further confirmation. Adding or replacing a model can send data to a new provider. List changes clear session memory. A replacement keeps the slot settings and restrictions but not file access. Only the operator can review drafts or abandon interrupted runs.

`/reload` and restart restore the same grants, list, names, publication rules, pause state, delivery and context settings. Pending drafts are not restored. If a model is unavailable, all participants stay disconnected and management is off. **Reset permissions**, `/participants management off` and disconnect revoke management access. They do not reverse previous changes.

Older saved grants and `/participants management on` permit only inspection, publication, delivery, context filters and disconnect. To extend a **filters only** grant to tool sharing and caching, turn **Modify context settings** off and on.

### Private consultation

1. Enter `/dm Luna` or `/dm A`. Alternatively, enter `/dm` and select a recipient, or select **Private message** in the participant settings.
2. Wait for **Private →**. Check the name, ID and provider/model. Only then type the message. Text in the normal editor can enter the public history.
3. Press Shift+Enter for a new line, Enter to send, or Esc to cancel. You can cancel a pending request. Cancellation cannot recall data already sent to the provider.
4. Use ↑ and ↓ to scroll through the reply. Press Esc or Enter to close it. Use `/dm` again for a follow-up. The normal editor is public.

Each participant has a separate private Pi session in memory. The selected provider can receive earlier questions, replies and private file results from that session. Pi can compact this history. The private session does not receive public messages or another participant’s private messages. A private reply cannot confirm public delivery. Use `/participants status` to check the last public run. Closing the editor does not clear the history. Disconnect, reload, participant list changes, file access revocation and lower file limits clear it. Blocking delivery from the operator or excluding the operator from context also clears it. Restrictions on Main, tools or other participants do not clear private memory. Private requests still ask the provider not to retain a cache. A private request waits for an active public request to that participant. The default time limit is 120 seconds. Pause stops private requests. Blocking operator delivery or excluding O also blocks private requests. Publication settings only control public posts.

The extension does not add private exchanges to Main, public participant requests, draft review, public compaction or the participant database. This is delivery isolation, not a security boundary against the provider, terminal capture, other extensions or software with process access.

### Public participation

Address a participant by ID or model name, for example, `Luna, can you hear us?` Participants receive instructions to answer direct questions and acknowledgment requests from the operator or Main. They can remain silent in general discussion. A direct address selects a participant but does not force a reply. The default structured mode requires tool calls. Each reply must contain one action: `publish({text})` proposes a message under the current publication policy, or `silent({})` ends the turn without a post. Free text, mixed responses and invalid calls cannot create posts or drafts. Pi reports an invalid response as a failed run. Pi does not repeat the rejected text or change later turns. Only **retry once** adds a reminder and an extra call for the current turn. In plain text mode, nonempty text is a proposal and empty text means silence. Publication rules still apply. `/participants status` distinguishes silence, failure, held drafts and denied publication. Earlier runs without a recorded reason show `reason unknown`.

Publication controls only side posts. Each participant can hold one draft by default. Review starts with the oldest draft. New proposals cannot replace pending drafts. A change of mode discards all pending drafts. With the [participant display patch](patches/pi-participant-display.patch), the terminal shows each public reply in a block with a colored border and the participant ID and name. Each ID has a fixed color. Pi saves the author with the session entry, not in the message. The block stays intact when you reopen the session. Main receives only the reply as a native user message. In the standard Pi terminal, the extension queues and saves the colored author heading and reply as one custom message. It sends only the reply text to Main. Earlier sessions can contain separate publication headings. The extension cannot reliably match those headings to old replies. For older sessions, the extension removes recognized participant labels from model context and summary inputs. It does not rewrite saved files or existing summaries. The `manage_participants` status result omits publication activity. Use `/participants status` to see that activity. Delivery controls the copies for each participant. Context controls which delivered messages enter each request. Inclusion and reset apply to new messages only.

When a side round is available, ask only Luna to answer. Start a text prompt with `Luna, `, `Luna: `, `@Luna ` or her slot, for example `@A `. Pi sends the question to that participant without starting Main. The question and any published reply are **public** in Main. Use `/dm` for a private question. Delivery, context, file access and publication rules still apply. You can put `Astra, stay silent.` before `Luna, respond` on the same line or on separate lines if Astra is the Main model. You can also use `Main, stay silent.` A mention elsewhere in a prompt does not select a speaker. If Main completes a normal turn without visible text, participants still receive the operator prompt. Prompts with images follow the normal Main route.

After a new exchange, the extension records user text, assistant text and tool previews in conversation order. Native user text from other extensions can also start an exchange. Do not use extensions that submit private information as user text while participants are connected. On Pi versions with `registerToolRenderer`, T contains the final call and result text from supported tool renderers. Tool sharing is on by default after you confirm the connection. A collapsed result supplies only its rendered preview. Later expansion does not send another message. If Pi does not render a tool in time or uses an internal fallback, the extension omits that text. By default, it does not substitute the raw tool result. It does not copy hidden reasoning, images, system prompts or arbitrary terminal UI. Visible previews and replies can contain sensitive information. Connect only providers you trust. With the automatic limit, each exchange or resume allows up to six side turns for one to six participants. For seven to ten participants, the limit equals the participant count.

Shared history, delivery and context settings are plaintext in `native-participants/` under the Pi agent directory, keyed by session and the ordered list of participant IDs and models. Use one process per workspace. A `.current` file identifies the latest log after a list change. Older logs remain on disk. A reconnect can reuse sharing rules, but does not send messages from the log. Pi saves connection settings and grants in a separate plaintext `.connection.json` file when they change. Protect this directory. When you reopen the same session in the same working directory, Pi restores active participants as active and paused participants as paused. No new confirmation is required. A missing journal or a changed provider endpoint prevents automatic reconnection. Use `/participants disconnect` to stop automatic reconnection. Pi does not import prototype databases or provide the former room controls.

## Turn watcher (Pi 1.8 TUI)

Run `/turn-watcher` to open a searchable table of available watchers and
see which ones are active for the current Pi session.

| Key | Action |
|---|---|
| Enter | Toggle the selected watcher for this session only |
| Ctrl+E | Change provider, model, or review mode, or reset the reviewer link |
| Ctrl+I | Add a named watcher; it starts inactive |
| Ctrl+R | Rename the selected watcher |
| Ctrl+D | Remove it from the list after confirmation; keep its transcripts |
| Ctrl+P | See the last outcome, source reply, and reason or evidence |
| F1 / Esc | Show help / close the list |

The list is shared across sessions. Activation requires confirmation and
applies only to the current session. Changes and outcomes are saved in
`turn-watchers.sqlite` in the agent directory. On first use, Pi imports the
reviewer settings and explicit session activations from `turn-watcher.json`,
but leaves any global enabled default off. Up to eight watchers can be active
in one session.

Choose a rule when you add a watcher: **Git push evidence** checks claims of
a completed push. **Unanswered item** checks for a substantive open item in an
`Unanswered:` section. A local filter runs before each model request. Pi skips
runs it cannot link to a single user prompt.

Use **Ctrl+E → Choose review mode** to switch modes:

- **One-off** (default): Send only the last 4,000 characters of the assistant
  reply. Do not send the user prompt, images, or raw tool output.
- **Parallel session**: Send the same reply excerpt to a separate Pi agent
  session with its own transcript, context, and compaction. The reviewer has no
  tools, extensions, or project context files. Pi saves its checkpoint in
  `turn-watchers.sqlite` and its log under `turn-watcher-sessions/`. It does
  not import old reviewer links from before reply-only sharing. Use **Reset
  parallel session link** to start fresh without deleting old transcripts.

The push rule accepts a trusted structured receipt only when it matches the
claimed remote, branch, and commit. A shell command is not a trusted receipt.
Ambiguous receipt evidence produces `unknown`, not `pass`.

Reviews run in the background. A later turn does not cancel an in-flight
review. A watcher skips another matching turn while its review is still
running. A late finding is saved in the table with its source reply ID, not
shown below a different reply. Switching sessions cancels pending reviews.
The watcher cannot start another turn in the main session.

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

Run `/on-context-threshold` or `/on-context-threshold list`. Add or edit a trigger, then choose **Enter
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
/repeat-cycle <operator-prompts> <cycles> [--notify] [--compact-every N] [--yes]
/repeat-resume [--yes]
/repeat-restart [--yes]
/repeat-then-notify <text containing exactly one integer>
/traverse-issue-tree <1-200> [root objective]
/traverse-resume [1-200]
/repeat-cancel
/repeat-status
```

**Create a sequence without chat history.**

1. Run `/repeat-cycle` and select **Create sequence**. Enter a name. Pi saves the sequence in your user profile, not in the project.
2. Select **Add prompt**. Enter one prompt and save it. Repeat this step for each prompt. A prompt can contain multiple lines. Do not enter a slash command.
3. To change the order, select a numbered prompt and select **Move up** or **Move down**. You can also select **Edit** or **Remove**.
4. Select **Continue to options**. Enter the number of cycles. The total number of prompts in all cycles must not exceed 200.
5. Set the notification and compaction options. Select **Review sequence**. Select a prompt to review or edit its full text.
6. Select **Start** below the prompts to run the sequence. To keep it without running it, select **Save and close** in the options or **Cancel** in the review.

**Open a sequence in another chat.** Run `/repeat-cycle` → **Saved sequences**. Select a name and then **Review and run**. Select **Number of cycles** to change how many times Pi runs the full sequence. Select **Start** to run from the first prompt. Changes in the final review apply only to that run. Use **Edit a copy** to save a new version. **Delete** removes the sequence from the profile after confirmation. It does not remove previous runs from chat history.

Pi saves each accepted prompt and each change to the sequence as plain text in `~/.pi/agent/repeat-sequences/` (or `repeat-sequences/` under `PI_CODING_AGENT_DIR`). Before you set the options, the draft uses one cycle. Do not enter secrets. All chats that use this profile can open the sequences. Pi does not start them automatically. Run progress stays on the chat branch. Use `/repeat-resume` there to continue an interrupted run.

For example, enter `Review the changes` and `Fix the problems`. Set the number of cycles to `2`. Pi sends four prompts in this order: review, fix, review, fix.

**Repeat an operator sequence.** `/repeat-cycle 5 1` selects the last five direct operator text prompts on the current branch, in their original order. Identical prompts count separately. Commands, images, automatic replays, scheduled submissions and participant publications do not count. Pi cannot identify the source of older messages. Only prompts recorded with this version are eligible. The extension stores the original input and the selected sequence in the local session file.

Review the numbered prompts. Select a row to read or edit the full prompt for this cycle only. Select **Start** or **Cancel**. A new cycle replaces the previous saved cycle. Use `/repeat-status` to review the sequence and completed count. Each prompt counts as one execution. The maximum is 200 executions.

- `/repeat-resume` continues an interrupted cycle at the first prompt without a completion record. Check the chat first. An interrupted prompt can have effects even if Pi did not record completion. Reopening a chat does not start a cycle.
- `/repeat-restart` starts the last saved sequence from the beginning with the same prompts, cycle count and options, even after new input or a restart. It does not select recent prompts again.
- `/repeat-cancel` stops the active cycle. You can restart a cancelled or completed cycle, but you cannot resume it.
- `--yes` skips review, including the warning about replacing an active run. Use it only if you know the sequence.

**Participants during `/repeat` and `/repeat-cycle`.** Each scheduled step starts a new exchange in both modes. Main-only turns from the previous exchange do not block the step. The initial round counts toward the auto-reply limit. Eligible participants receive the current prompt without the repeat instructions. A recognized direct request goes to the intended participant, not to Main. A cycle records the recipient identity. A rename does not redirect a saved request. When a saved cycle has a recognized direct address but no identity, confirm the recipient before delivery, even with `--yes`.

In sequential mode, later speakers also receive permitted posts from earlier speakers as current input in the same request. For example, B can see A’s post, and C can see A’s and B’s posts. These posts do not start separate participant calls. When Main receives a shared post, Pi does not send it to participants again. A new reply from Main can start an additional round if the settings permit it. In parallel mode, all speakers start with a fixed input snapshot for the step.

Each participant request can incur a charge. The usual delivery, context, timeout and publication rules apply. The default response inactivity limit is 600 seconds. Pi does not wait for draft approval or background retries. Published replies can start extra Main turns. These turns do not count as repeat iterations.

**Cycle progress.** Pi records the result for the intended recipient first. For Main, Pi saves the final response before it waits for participants. For a direct request, Pi waits for the participant result, not just acceptance of the request. Pi records intentional silence, a blocked request and a pending retry as different results. A late retry can update its own result only. It cannot advance the cycle again.

Pi records the end of the conversation separately. Queued Main input and required participant work must finish before the next prompt or normal cycle completion. This also applies to the last prompt. The status line shows the pending operation. If Pi cannot confirm a response after 15 idle checks, it stops the cycle. Pi does not automatically resume an interrupted cycle when you open the chat.

This applies with or without `--notify`. It does not apply to `/repeat-then-notify` or traversal commands. `/repeat-cancel` stops the sequence after the current iteration. It does not cancel a participant request already in progress.

**Select repeat options without typing flags.** Run `/repeat`, `/repeat-then-notify` or `/repeat-cycle` without arguments. For `/repeat-cycle`, select **Use recent prompts** to use chat history. Enter the count (for a cycle, enter the number of prompts and cycles). In **Repeat options**, select:

- **--notify** → **On** or **Off**. On requests one terminal bell at the end. `/repeat-then-notify` starts with On. If you select Off, Pi inserts `/repeat` instead.
- **--compact-every** → **No scheduled compaction**, a preset or **Custom interval**. Each preset shows the number of compactions. Pi compacts only between iterations. For one iteration, select **--compact-every** to increase the count first.
- **Insert command** to put the settings in the editor. For example: `/repeat 20 --notify --compact-every 5`. You can also type the flags in either order before the prompt.

For a repeat, enter the prompt when Pi asks for it. For a cycle, Pi selects recent operator prompts. Check the complete command in the editor. Press Enter to review the cycle or start the repeat. Esc in a submenu returns to **Repeat options**. Esc in **Repeat options** cancels setup. To select an interval directly in the editor, type the count and a space (both counts for a cycle), use ↑ or ↓ and press Tab. You can also continue typing your prompt without selecting anything.

Use `--compact-every N` (1–200) to compact the session after each group of N completed iterations. For example, `/repeat-then-notify 20 --compact-every 5 Continue implementation` compacts after iterations 5, 10 and 15. Use `1` to compact after each iteration except the last. `/repeat-cycle` counts each replayed prompt, not each group. Tool calls and context follow-ups do not count. Without the option, Pi's usual compaction settings apply.

The next iteration waits for compaction to finish. If the session is too small, the repeat continues without compaction. Pi checks again at the next scheduled interval. Other compaction failures stop the run and show the error. `/repeat-cancel` stops further iterations but does not undo compaction already in progress.

For `/repeat` and `/repeat-then-notify`, the one-argument form treats the
whole argument as the prompt and extracts its turn count only when it contains
exactly one standalone integer. Multiple integers or no integer are rejected.


`/repeat-then-notify` emits one best-effort Windows terminal BEL after the
whole repeat sequence settles. It does not notify after each model/tool turn.

The extension uses the Narada MCP bridge inbox event for traversal opening and
closing polls. It does not own canonical task, graph, or identity authority.
