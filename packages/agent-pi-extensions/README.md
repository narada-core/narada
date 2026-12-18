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

## Participant token usage

After each public exchange, Pi shows uncached input, cached input and output for each participant and the combined turn. The extension processes overlapping exchanges in order. Cache writes count as uncached input. The cache hit rate is the fraction of input served from cache. Only `/participants usage` shows `Last request`. It shows the input and output of the last participant call as a fraction of the model's capacity. It does not predict the size of the next request. Main uses Pi's current context estimate. `Unknown` means that no count was available. `Partial` means that some calls had no count.

Each participant keeps its identity when you change its name, remove another participant or use `/reload`. A new connection gets a new identity. The report marks earlier connections as `previous`. Older usage records without an identity show `[?]`. Each participant has a separate public cache key. All public calls use the same cache retention setting, including calls that read files. The provider can cache file contents. Private calls always request no retention. A retention setting does not guarantee cache hits.

Pi 1.10 uses the same native usage records for `/participants usage`, `/session` and the footer. These records include silent replies and both calls for a file read. Turn displays do not affect the counts. `/participants usage` shows Main and participant calls only. `/session` can also include other work, such as compaction. Counts depend on the data the provider returns. Private counts appear separately in `/participants usage` for the current connection only. Pi does not save them or add them to `/session`.

## Participant management

**Main is the native Pi conversation.** Run `/reload`. Use `/participants` to open the list. Press Tab to add a participant. You can also use `/participants connect` to select a model or specify up to ten models. For example:

```text
/participants connect openai-codex/gpt-6-sol
```

Confirm the provider. Continue to type in the normal Pi editor. O is the operator. P is the existing Pi assistant. T identifies the text that Pi renders for tools. Each participant keeps its ID (A through J) until removal or disconnect. If you remove A, B and C keep their IDs, including after `/reload`. The next participant gets the first free ID (A in this example) and goes to the end of the list.

| Pi command | Action |
| --- | --- |
| `/participants` or `/participants list` | Type to filter. Use ↑ and ↓ to move, Enter to open the selected item, Tab to add, Ctrl+R to rename, Ctrl+D to remove, F1 for help and Esc to close. |
| `/dm` or `/dm Luna` | Select a connected participant or open the private editor by name or ID. Do not put the message on the command line. |
| `/participants add [provider/model]` | Add one participant. If you omit the model, Pi asks you to select one. |
| `/participants remove A` | Remove A after confirmation. Removing the last participant disconnects the list. |
| `/participants status` | Show management access, each model, its publication mode, any pending draft and the last run result. |
| `/participants settings` | Open **Default settings** for this session. |
| `/participants settings A` | Open **Settings** for participant A. |
| `/participants usage` | Show session totals, cache statistics, Main context use and the last request size for each participant. |
| `/participants name A Luna` | Name participant A. Use `/participants name A -` to remove the name. |
| `/participants management on` | Let the main model manage connected participants. Default: off. |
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
| `/participants context A exclude P` | Omit P's replies from A's model requests. Use `include P` to reverse this. |
| `/participants context A reset` | Clear exclusions for new messages. |
| `/participants pause` | Cancel side requests. Continue recording eligible messages locally. |
| `/participants resume` | Resume for new messages only. Do not send a backlog. |
| `/participants abandon ID` | After review, close an interrupted run without repeating it. |
| `/participants disconnect` | Confirm to stop recording and clear pending drafts and file permissions. |

Select **Add participant**, then select a provider and model. Check the sharing notice and confirm. Enter a name or press Enter or Esc to keep the saved name or default ID. The list opens again after each addition.

You can change the list while Main works. Pi asks for confirmation before it replaces an active participant conversation. If you confirm, Main continues. Neither list receives the unfinished exchange. Sharing starts with the next operator prompt. If you cancel, the current conversation continues. Finish participant requests and review pending drafts before you replace the list.

**Before you change the list:** Wait for active requests to finish and review pending drafts. Adding or removing a participant starts a new public history. Pending messages stay in the old log. Remaining participants keep their IDs, names, permissions, publication modes and rules for remaining sources. Pause stays in effect. A new participant uses the session defaults and starts without file access. Delivery to and from new participants is allowed by default. Check the rules before the next prompt.

When connected, select a participant and select **Rename**. Use a unique name of 1–32 characters. Start with a letter. You can also use digits, underscores and hyphens. Pi saves names for this session and model order. All side models receive the names. New posts show the name and ID, for example `Luna [A]`. Use the current IDs in commands. Select **Reset name** to remove a name.

Select a participant to change file access, publication, future deliveries or context. **Review draft** appears only if a draft is pending. Esc keeps the draft in the menu and in `/participants review A`. Changing publication mode with pending drafts requires confirmation. Main cannot discard drafts through a delegated publication change or disconnect. Select **Status** at the top level to check the connection. After a change, the participant menu shows the new values. Select Back to return to the list.

### Participant settings

To let Luna start a Main turn, open `/participants` → **Luna [A]** → **Settings** → **Conversation** → **Start Main after publication** → **on**. Confirm the warning. Main can use its normal tools. This setting is off by default. A published response to a normal operator exchange can start Main if Main is idle and participation is not paused. A denied or held proposal cannot start Main. An approved draft shares the original exchange's limit. Direct addresses, private messages and resumed work do not allocate new follow-ups. A custom Main follow-up cannot start another participant exchange.

Select **Effective settings and permissions** to check which rules apply to a participant. This view shows delivery blocks, context exclusions, tool result sharing, cache policy, and model limits. The menu stays in the current settings group after a change. Back returns to the parent page. The direct settings command makes one change and closes.

Use **Default settings** to change session defaults. **Built-in** and **Session** show their source. A participant uses **Inherited** values unless you select an **Override**. Select **Inherit default** for one field or **Reset settings** for all fields at that level. Review pending drafts and wait for requests to finish before changes. Changes apply to the next request. Session defaults, including additional instructions, are plaintext in a session-specific `.settings.json` file in `native-participants/`. Overrides stay with a member across list edits and `/reload`, not after removal, disconnect or process exit. Settings do not grant file or management access. **Restrictions** lists fixed rules.

| Group | Controls and limits |
|---|---|
| Conversation (session) | Main follow-ups 1–6 (default 1); side turns 1–32 or 0 for automatic; least recently served or list order; recognize names and @slots, @ prefixes only or @slots only. |
| Conversation (participant) | Main trigger, direct addressing, additional instructions (4,000 characters), structured or plain text, discard or retry once, 1–10 drafts. A retry cannot repeat a file read. |
| Context and caching | Cache retention: provider default, none, short or long. Pi 1.10.0 uses the same cache key policy for short, long and provider default on Codex. The Codex participant menu shows only provider default and none. |
| Model settings | Provider default, low, medium or high reasoning effort on supported OpenAI-compatible reasoning models. |
| Resource limits (participant) | Output 1–131,072 tokens per call (default 1,500). The participant menu shows model limits, including the 16-token minimum for OpenAI Responses and Codex, and identifies unsupported overrides; public and private deadlines 1–600 seconds (defaults 30 and 60); 0–8 reads per request and 1–2,000 lines per read. |
| Resource limits (session) | Render wait 0–2,000 ms (default 150); 1–10 participants; 1–32 nickname characters. A smaller name limit applies to new names. |

**Participant compaction.** In `/participants`, select a participant, then **Compaction**. **Compact now** asks Pi to summarize that participant’s public and private histories separately. Pi skips empty, short or busy sessions. **Compact on /compact** is off by default. When on, it runs after successful manual compaction of Main, not after automatic compaction. Pi also reports extension-initiated manual compaction as manual. Main instructions and summaries are not forwarded. **Compact on threshold** defaults to 90%. Select **Edit** and enter 1–100. Pi checks each session independently on participant turns. Overflow recovery remains active. Compaction can incur provider charges.

Each participant has its own in-memory Pi session. The router sends only new, permitted messages. Pi retains normal exchanges, including the participant’s own responses, and manages compaction. It does not import the Main transcript or replay the participant journal. Resume does not deliver a backlog. Connection, reload and list changes start empty sessions. A new exclusion or delivery denial clears both sessions for the recipient. Changes to the system prompt, thinking level or tool definitions keep the conversation unless access restrictions require a reset. After a cancellation, provider error or invalid response, Pi resumes from the last completed turn. It does not restore a revoked session. Pi uses its own summary settings for compaction. Public usage includes summary costs. Private usage stays in memory.

**Public session memory.** The participant can use permitted tool previews, shared results and file contents in later replies. Each new file read still requires a new operator request, current permission and an available read budget. Pi clears the affected session when file access ends, a file limit decreases or the effective tool sharing mode changes. A reset cannot recall data sent to a provider or remove published messages.

**Temporary sessions.** Only a format retry starts with an empty temporary session. Pi disposes of that session after the request. It does not copy the temporary transcript into normal memory. Publication rules still apply to public replies.

For Codex, `/participants usage` compares the latest two prepared public requests for each participant in this connection. It checks the cache key, endpoint and request settings, and compares serialized input in 256-byte blocks up to 64 KiB. The matching byte count is a lower bound, not a token count. Only the provider can report cached tokens. Pi keeps the comparison hashes in memory only. The public usage note records whether this is the first request or, for later requests, the key and configuration comparison, input equality, matching byte count and the number of previous input items that still match from the start. The note identifies the session type (`session` or `temporary`), the number of new rows and the request phase. Prepared-input comparisons use the last completed provider response, not a failed response. Changes to instructions and tools are flagged separately. Reload clears the comparison baseline. Private requests do not participate.

**Cache tests.** `pnpm test:participant-cache SESSION.jsonl A` checks recorded public usage. It does not contact the provider. It reports totals for up to 20 recent turns, including retries and unknowns. Temporary sessions do not count as comparable follow-ups. Run `node --import tsx --test test/participant-session.test.mjs` for offline tests. `node --import tsx test/participant-session-probe.mjs --live` makes four billable synthetic requests to Luna with a simulated reader and sample tool output. It cannot read local files. For a live router test, run `PI_LIVE_PARTICIPANT_PROBE=luna node --import tsx --test --test-name-pattern='live Luna router' test/native-participants.test.mjs` in Bash. This test sends four public and two private synthetic prompts to Luna. Provider calls incur charges. The test uses a separate connection, blocks file reads and checks recall, isolation and cache key stability. Cache hits depend on the provider.

**Share tool results (off by default).** This setting shares command output, test results and file changes. It does not give permission to use tools. Select **Default settings → Context and caching → Share tool results → on** for current and future participants that use the session default. To share only available previews with one participant, select that participant → **Settings → Context and caching → Share tool results → off**. The setting applies to any model or slot. Select **on demand** to list available result indexes instead of sending the results automatically. The participant can call `shared_results` once per public turn to get the eligible results for this exchange. This adds one provider call and can increase cost. It does not execute a command or read a file. No lookup is available in private requests. Existing **on** settings continue to send results automatically. For each ordinary public exchange, Pi can share up to four recent built-in `bash`, `edit` or `write` results in the current request. Each result identifies its tool message by index. When the exchange ends, the router discards its lookup data. Results already sent remain in the participant’s Pi session. The previews or placeholders stay unchanged. These include command or path (up to 1,200 characters), tool status and text with edit diff when available (up to 4,000 characters per result, plus omission markers). T delivery and exclusions apply. The participant journal stores the preview or a placeholder, not the extra text. Provider requests and replies can expose secrets. This setting does not let a participant execute commands.

Participant menus show **Setting: Current value**. Select a setting to see its choices. For example, **Publication: Automatic** offers **Automatic**, **Require approval** and **Blocked**. Blocking posts does not stop requests.

**File access (off by default).** Open `/participants`, select a participant, then select **File access: Off → On**. Check the provider and confirm. Select **File access: On → Off** to revoke access. Use `/participants status` to check each participant. If access is unavailable, activate Pi’s built-in `read` tool. If the read limit is zero, set **Settings → Resource limits → File reads per request** to 1 or more. A limit does not grant permission. **Share tool results** does not grant permission either. Only the operator menu can change this setting. Neither a name in a message nor the management tool grants access. The same participant keeps permission after `/reload`, a rename or a change to another participant. Removing the participant, disconnecting, changing sessions or losing the built-in reader clears permission. A new participant starts without permission, even if it uses the same name, model or slot. Pi keeps this permission in memory only.

By default, a participant with permission can read one text file per new operator request in Main or `/dm`. Give the exact path. This uses Pi's built-in `read` and Main's working directory. Main must have the built-in reader active. **The reader runs as your OS account and does not run other extensions' permission hooks.** This includes absolute paths outside the project. Do not enable it if you rely on those hooks or do not trust the provider with local files. There is no write or shell access. The provider can receive file text in later calls in the same session. Pi does not write the file result to the participant journal or the T preview stream. A participant can quote the text in a reply. Revocation cannot recall sent data.

Only the operator can grant management access. You can run `/participants management on` before or after you connect. If disconnected, the main model can only check status. In the same Pi session, `/reload` restores the connected models in order, names, publication rules, pause state and management permission. It reopens the same delivery and context settings. It discards pending drafts. If any model is unavailable, all participants stay disconnected and management is off. An explicit disconnect prevents automatic reconnection. The `manage_participants` tool lets the main model check status, pause, resume, disconnect, and change publication, delivery and context settings. These changes can send more data to connected providers. Access ends on disconnect, session navigation or process exit. Turning access off does not undo changes. Only the operator can connect providers, review drafts or abandon interrupted runs. Side participants do not get this tool.

### Private consultation

1. Enter `/dm Luna` or `/dm A`. Alternatively, enter `/dm` and select a recipient, or select **Private message** in the participant settings.
2. Wait for **Private →**. Check the name, ID and provider/model. Only then type the message. Text in the normal editor can enter the public history.
3. Press Shift+Enter for a new line, Enter to send, or Esc to cancel. You can cancel a pending request. Cancellation cannot recall data already sent to the provider.
4. Use ↑ and ↓ to scroll through the reply. Press Esc or Enter to close it. Use `/dm` again for a follow-up. The normal editor is public.

Each participant has a separate private Pi session in memory. The selected provider can receive earlier questions, replies and private file results from that session. Pi can compact this history. The private session does not receive public messages or another participant’s private messages. Closing the editor does not clear the history. Disconnect, reload, participant list changes and permission resets clear it. Private requests still ask the provider not to retain a cache. A private request waits for an active public request to that participant. The default time limit is 60 seconds. Pause stops private requests. Blocking operator delivery or excluding O also blocks private requests. Publication settings only control public posts.

The extension does not add private exchanges to Main, public participant requests, draft review, public compaction or the participant database. This is delivery isolation, not a security boundary against the provider, terminal capture, other extensions or software with process access.

### Public participation

Address a participant by ID or model name, for example, `Luna, can you hear us?` Each participant gets its own identity and instructions to answer direct questions even if P has replied. A direct address selects a participant but does not force a reply. The default structured mode requires tool calls. Each reply must contain one action: `publish({text})` proposes a message under the current publication policy, or `silent({})` ends the turn without a post. Free text, mixed responses and invalid calls cannot create posts or drafts. Pi reports an invalid response as a failed run. Pi does not repeat the rejected text or change later turns. Only **retry once** adds a reminder and an extra call for the current turn. In plain text mode, nonempty text is a proposal and empty text means silence. Publication rules still apply. `/participants status` distinguishes silence, failure, held drafts and denied publication. Earlier runs without a recorded reason show `reason unknown`.

Publication controls only side posts. Each participant can hold one draft by default. Review starts with the oldest draft. New proposals cannot replace pending drafts. A change of mode discards all pending drafts. Published messages show the author and model. They enter Pi's transcript and can reach P on a future turn. They do not start P automatically unless you enable that setting. Delivery controls the copies for each participant. Context controls which delivered messages enter each request. Inclusion and reset apply to new messages only.

To ask only Luna to answer, start a text prompt with `Luna, `, `Luna: `, `@Luna ` or her slot, for example `@A `. Pi sends the question to that participant without starting Main. The question and any published reply are **public** in Main. Use `/dm` for a private question. Delivery, context, file access and publication rules still apply. You can put `Astra, stay silent.` before `Luna, respond` on the same line or on separate lines if Astra is the Main model. You can also use `Main, stay silent.` A mention elsewhere in a prompt does not select a speaker. If Main completes a normal turn without visible text, participants still receive the operator prompt. Prompts with images follow the normal Main route.

After an ordinary interactive exchange, the extension records the unexpanded operator text, assistant text, and tool previews in conversation order. On Pi versions with `registerToolRenderer`, T contains the final call and result text from supported tool renderers. Tool sharing is on by default after you confirm the connection. A collapsed result supplies only its rendered preview. Later expansion does not send another message. If Pi does not render a tool in time or uses an internal fallback, the extension omits that text. By default, it does not substitute the raw tool result. It does not copy hidden reasoning, images, system prompts or arbitrary terminal UI. Visible previews and replies can contain sensitive information. Connect only providers you trust. With the automatic limit, each exchange or resume allows up to six side turns for one to six participants. For seven to ten participants, the limit equals the participant count.

Shared history, delivery and context settings are plaintext in `native-participants/` under the Pi agent directory, keyed by session and the ordered list of participant IDs and models. Use one process per workspace. A `.current` file identifies the latest log after a list change. Older logs remain on disk. A reconnect can reuse sharing rules, but does not send messages from the log. Restart does not connect automatically. Pi does not import prototype databases or provide the former room controls.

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
