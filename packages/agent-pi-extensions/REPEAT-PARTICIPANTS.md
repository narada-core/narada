# `/repeat-cycle` with `/participants`: configuration and progress inventory

Scope: standard Pi 1.12.0 with the local Narada extensions. This is a description of the working tree, not a new scheduler specification. The saved Grothendieck example is evidence from one session. A setting in the working tree does not prove which code an earlier run loaded.

**Start here:** A repeat step, a Main turn, a participant round, a participant turn and a model call are different units. There is no single counter for all five. To investigate a stop, first identify which unit is still open, who owns it, and which event can close it.

## Agreed changes: participant compaction (Stage 2)

These decisions apply to automatic participant compaction after a valid final response or intentional silence. They do not make a tool request or pre-response overflow a completed turn.

- **1 — Completion:** End the response timer and process the final result under the publication policy before compaction. Compaction must not delay Main, other participants or the repeat sequence. Do not retract a completed result if compaction fails.
- **1a — Pending inputs:** While the member compacts, retain eligible inputs in order. After success, apply delivery and context restrictions and send one combined request if inputs remain. Do not replay individual rounds. Start the response timer when the new request starts.
- **1b — Failure:** Preserve context and pending inputs. Retry once. If the second attempt fails, pause only that participant until manual intervention. Show the retry, pause reason and pending count.
- **1c — Inactivity:** Use a separate configurable inactivity timer for each participant's compaction attempt. Default: 600 seconds. Start it at attempt start and reset it on progress from that attempt only. Expiry counts as a failed attempt under 1b. A retry gets a fresh timer. Do not count Main activity, new pending inputs or another member's progress.
- **1d — Progress:** Reset the timer when the current attempt makes measurable progress. Count a provider event that confirms processing has advanced, new reasoning or output tokens, or completion of a processing stage. Do not count network keep-alives, duplicate events, unchanged status or late events from an earlier attempt.

- **1e — Overflow before a final response:** Stop the response timer. Do not mark the interrupted request complete. Retain its inputs and combine them with eligible inputs that arrive during compaction, in chronological order without duplicates. After successful compaction, apply current delivery and context restrictions and submit one combined request. Start a fresh response timer at submission. Do not also retry the original request separately. If compaction fails, apply 1b.

- **1f — Immediate overflow of the combined request:** Pause only the affected participant immediately. Do not compact again, retry the request or discard inputs. Preserve the context and pending inputs for manual recovery. Report the required context size and available capacity in tokens. Mark unavailable values as unknown. This is a request overflow after successful compaction, not a compaction failure. The retry in 1b does not apply.

- **1g — Inputs during a pause:** Discard new inputs for the paused participant. Do not queue them or replay them on resume. Keep the context and inputs already pending when the pause began. This rule does not remove messages from the shared conversation or affect delivery to other actors.

- **1h — Manual resume after compaction failure:** Ask the operator to select one action: retry compaction now, resume with the existing context without compaction, or start with a fresh context. If the operator cancels, keep the participant paused. This choice applies to a pause after failed compaction (1b), not repeated overflow (1f).

- **1i — Reload, session restart or crash:** Discard all pending participant compaction state, including interrupted requests, accumulated inputs, timers and retry counts. Do not restore or replay that work. This overrides 1a–1h across restarts. It does not erase published messages, saved settings or repeat checkpoints.

## Agreed changes: participant response timeout (Stage 2)

- **2 — Inactivity:** Give each participant an independent response timer. Start it when the request starts, not while the participant waits in a queue. Reset it only on measurable progress in that participant's active response. Apply the progress criteria in 1d. Stop it on completion, cancellation or transition to compaction. Compaction uses its own timer (1c). Activity from Main, other participants or the repeat scheduler does not reset this timer.

- **2a — Response timeout:** Cancel the timed-out attempt and retry once with a fresh inactivity timer. Ignore late results from expired attempts. If the retry also times out, skip this response and keep the participant eligible for subsequent turns. Do not pause the participant. Compaction failures follow 1b instead.

- **2b — Independent retry:** Release the repeat step's wait for this participant at the first response timeout. Retry the original request in the background without adding new inputs. Do not block Main, other participants or the next repeat step. If the retry succeeds, apply the current publication policy and deliver the result once. Do not advance the repeat checkpoint again. Ignore late results from the expired first attempt as specified in 2a.

- **2c — Inputs during a response retry:** Keep new eligible inputs in chronological order, separate from the original request. After the retry succeeds or times out, apply current delivery and context restrictions. If eligible inputs remain, submit them once as one combined request with a fresh inactivity timer. If compaction starts first, retain those inputs under 1a. Do not include the expired request in the combined request.

## Agreed changes: common conversation readiness (Stage 3)

- **3 — One readiness rule:** All automated prompt sources must use the same conversation readiness check before submitting the next prompt. `/repeat-cycle` owns the plan, submission and checkpoints. `/participants` owns participant scheduling, automatic exchanges, retries and compaction. It admits each scheduled repeat step independently of earlier Main-only reservations (5). Neither extension reads or changes the other's internal counters. Background compaction and independent response retries do not block readiness (1, 2b).
- **3a — Ready for the next automated prompt:** All six conditions must hold at the same time: Main is idle; Main has no pending inputs; no participant is generating an initial public response; no automatic exchange is pending; Main is not compacting; no publication awaits delivery to Main.
- **Nonblocking activities:** Participant compaction, background response retries, drafts awaiting operator approval, paused participants and private participant conversations do not prevent readiness. If a background retry produces a publication for Main, that publication blocks readiness until delivery. Any resulting pending Main input or active Main turn then blocks readiness under the same rule.

- **3b — Prolonged wait:** If an automated prompt is still waiting for conversation readiness after a configurable interval, warn the operator and continue waiting. Do not interrupt the conversation, pause the prompt source or force submission. The warning interval is independent of participant response and compaction timeouts.

- **3c — Default warning interval:** Warn after 30 minutes of continuous waiting for conversation readiness. The operator can change the interval. Show the current reason for the wait throughout the wait.

- **3d — Ownership:** An independent Narada extension owns the common readiness check, wait status and warnings. Neither `/repeat-cycle` nor `/participants` owns this logic. Use standard Pi extension interfaces. Do not require a modified Pi runtime.

- **3e — Activity reporting:** Use activity start and completion events to update readiness. Periodically compare the recorded activity with the current activity reported by each source through a common interface. Check for missing events and stale records without reading another extension's internal counters.

- **3f — Stale activity records:** Remove a stale record automatically only when its owner confirms that the activity ended. Otherwise, retain the record, warn the operator and keep its existing effect on readiness. A missing reply is not confirmation.

- **3g — Operator inspection and recovery:** `/readiness` lists all active operations and identifies which ones block automated prompt submission. The operator can select a stale record for manual recovery. Require explicit confirmation before changing the record. Inspection alone must not change readiness.

## Agreed changes: repeat progress (not yet implemented)

- **4 — Two saved checkpoints per step:** Record completion of the intended recipient's final response to the owned prompt separately from completion of the conversation (see 7). Record the second checkpoint when the common readiness conditions in 3a hold again. Associate both checkpoints with the same plan and step. An extra Main turn must not count as another step. A saved recipient response lets recovery distinguish a processed prompt from one that still needs a response.

- **4a — Resume after the recipient completed:** If the recipient response checkpoint exists but the conversation checkpoint does not, `/repeat-resume` skips the interrupted exchange. Do not resend the prompt or restore participant exchanges. Wait for common readiness, then advance to the next step or finish the plan if this was the last step.

- **4b — Resume before the recipient completed:** If the intended recipient was interrupted before completing its final response, `/repeat-resume` waits for common readiness and automatically submits the same prompt again for the same step. Do not ask whether to repeat or skip it. Earlier tool actions are not reversed and can occur again.

- **4c — Automatic resume:** Enable automatic resume by default. Save the operator's choice per session. After `/reload`, a Pi restart or a crash, apply 4a or 4b to an interrupted cycle when the session reopens. Wait for common readiness before submission. If disabled, require `/repeat-resume`. Do not reopen completed or cancelled plans.

- **4d — Explicit pause:** Support both graceful and immediate pause. A graceful pause lets the current conversation finish but prevents the next prompt. An immediate pause requests that the current conversation stop now and prevents further dispatch. Save the pause before requesting interruption. Both modes survive reload, restart and crash recovery. An explicit pause overrides automatic resume (4c) until the operator uses `/repeat-resume`. Apply 4a or 4b according to the saved checkpoints.

- **4e — Operator input during an active cycle:** Process the operator's prompt without pausing the cycle or changing the saved sequence. The operator's prompt does not consume a repeat step or satisfy its recipient response checkpoint. Wait for common readiness before submitting the next scheduled prompt.

## Agreed changes: exchange limits (Stage 4)

- **5 — Repeat-step admission:** Each scheduled repeat step starts a new exchange, including a direct request. In both modes, charge its initial round normally. Keep `followUps`, `runs`, trigger rules and ordinary operator-input reservations. Do not add a Main response cap or a conversation duration limit.

- **5a — Repeat-step inputs:** In sequential mode, include permitted posts from earlier speakers in the current request of each later speaker. Do not start a separate call for a post or present it again when Main receives it. A new Main reply can start a continuation within the limit. Parallel requests keep the original step snapshot.

- **6 — Individual eligibility for additional rounds:** Check each participant's own `trigger` setting before scheduling that participant in an additional automatic round. An enabled participant cannot enable another participant. Keep initial-round eligibility unchanged. This revises only the group trigger behavior in decision 5. The shared round limit and all other eligibility checks still apply to operator and repeat prompts alike.

- **6a — Explicit address by Main:** During an additional round, a direct address from Main makes the addressed participant eligible for that request even if its `trigger` is off. Do not change the saved setting or enable later unsolicited replies. This exception overrides only `trigger`, not a pause, delivery restrictions, publication permissions or shared limits.

- **6b — Configurable peer interaction:** Use two independent conversation settings. For each setting, the recipient can have an override: Inherit (default), On or Off. Apply the recipient's effective settings to each directed request, including follow-ups.
  - **Explicit peer addressing overrides auto-reply** (default On): On grants the one-request exception in 6a for a direct peer address. Off leaves the recipient's normal auto-reply eligibility unchanged. All other permissions and limits still apply.
  - **Peer exchanges block conversation progress** (default Off): Off treats peer-only work as background activity. Main, other participants and automated prompts do not wait for it. On counts the eligible peer exchange as pending work under 3a until it ends. This setting does not grant permission to respond.
  - If a message is submitted to Main, normal Main delivery and readiness rules apply.
- **6c — Main visibility:** Configure peer-message visibility at the conversation level and allow a per-participant override. Default: hidden. By default, do not tell the Main model that participants exist. Do not inject participant names, roster, status, peer messages, summaries or other evidence of peer exchanges into Main's context or trigger a Main turn for them. Keep operator-facing controls and status separate from model input. A hidden peer exchange can still block progress if configured under 6b. Apply the visibility rule before submitting a message to Main, not just when displaying it.
- **6d — Keep existing attribution:** For messages routed to Main, preserve the existing delivery of message text without an added author label. Keep the actual author visible to the operator and retain internal identity for permission checks. Do not add an attribution setting. A hidden peer message must neither enter Main's context nor trigger a Main turn.

- **6e — Recipient selection:** Use structured recipient metadata when available. If it is absent, use the existing address recognition rules with the configured address forms and direct-address settings. Apply delivery permissions and Main visibility after recipient selection. Do not add a second address parser.

- **6f — No recipient specified:** Use a conversation default with a per-sender override. Default: Main and all other eligible participants. Alternatives: Main only or peers only. Reuse existing delivery and context restrictions. This is a public broadcast by default, not a directed peer exchange under 6c. Current delivery rules target side participants and do not by themselves select whether Main receives a public post.

## 1. Five actors and their inputs

| Actor | Can initiate | Can receive or produce | State to inspect |
|---|---|---|---|
| Operator (O) | Start, interrupt, resume, change settings, approve a draft, submit or withdraw input | Prompt, direct address, command, private message | Input source, receipt if available, actual consumption, plan selection, queued commands |
| Main (P) | Model calls, tools, replies, permitted management actions | Repeat prompt, operator input, participant post, queued steering, threshold prompt | Run owner, abort, text result, tool results, pending input, compaction, settlement |
| Astra-A (A) | Own public proposal, silence or permitted evidence request | Filtered input and history, independent public and private sessions | A identity, permissions, queue, run, clock, call, compaction, proposal and delivery |
| Astra-B (B) | Same operations as A, independently | May receive a different subset or receive it later | B identity and state, not A's clock or outcome |
| Astra-C (C) | Same operations as A, independently | Can still be busy after A or B posts | C identity and state, including work from earlier rounds |

T is a source of rendered tool results, not a sixth model. O in the participant transcript denotes native user input, not proof that the operator wrote it. A slot, a nickname, a model name and a persistent participant identity are not interchangeable. A, B and C can use the same model. Never correlate posts by text alone.

## 2. Saved Grothendieck example

| Item | Observed value |
|---|---|
| Plan | 3 prompts × 66 cycles = 198 steps; `compactEvery=0`, `notify=false` |
| Last matching progress entry | `completed=1`, `closed=false`. The next unconfirmed step is cycle 1, prompt 2. This is not evidence that prompt 2 did no work. |
| Session defaults file | `execution=parallel`, `followUps=9999` |
| A | Astra-A; automatic publication; trigger on; not paused; file access off; public instructions set |
| B | Astra-B; automatic publication; trigger on; not paused; file access off; public instructions set |
| C | Astra-C; automatic publication; trigger on; not paused; file access off; no instruction override |
| All three | `openai-codex/gpt-6.3-astra`; 272,000-token window. Inherited in this tree: 35% threshold (95,200), 600 s public timeout, 4,000 output tokens per ordinary call. |
| Connection | Public memory retained; participant management by Main disabled. File access is a separate permission. |

**Observed timeline (UTC, 2026-12-30):** At 19:07–19:08 all three returned `toolUse`. Pi recorded compaction usage for B at 19:12:32, A at 19:13:01 and C at 19:16:08. All three had new calls at 19:20. At 19:48:05 Main recorded its duration. At 19:53:20/27/29 Pi recorded A/B/C `toolUse` with 133/494/604 output tokens. The participant summary followed at 19:58:07. The UI reported three timeouts. There was no compaction usage entry for that round. The log does not identify the tool names, the exact timer starts, or the operation active at expiry. No usage entry does not prove that compaction started, failed or never ran.

## 3. Configuration register

Read participant values in this order: built-in value → session default → member override where allowed. Inspect the live connection and permissions separately. The cycle saves its prompts and options, **not** a frozen copy of the participant settings. Recheck settings after edits, reconnect, branch change and reload.

### Repeat and Main

| Control | Values and effect |
|---|---|
| Prompt source | Recent eligible interactive operator text or a sequence selected in the editor. Inspect actual ordered prompts, not the last N visible messages. A participant post must not enter the operator selection. |
| Plan | `/repeat-cycle <operator-prompts> <cycles>`; product 1–200. `--yes` skips review. `--notify` requests a finish notification. `--compact-every N` requests Main compaction between steps; zero disables this schedule only. |
| Position | For `k=completed`, `p=prompts.length`, while `k<total`: next cycle = `floor(k/p)+1`; next prompt = `k % p + 1`. `nextIteration` advances on dispatch, not on completion. |
| Stop and recovery | `/repeat-status`, `/repeat-cancel`, `/repeat-resume`, `/repeat-restart`, Main stop marker, abort, reload and branch change. Resume uses the saved count. Restart begins at the first prompt. Neither reverses earlier side effects. |
| Other Main work | Manual or queued `/compact`, threshold and overflow compaction, idle compaction, context-threshold prompts, queued user messages, participant posts and other scheduler activity. Record each source separately. |

### Participant settings

Defaults below are from `extensions/participant-settings.ts`. **S** means session-only. **M** means a member can override the default. A model or provider can further restrict a value.

| Scope | Setting | Default and alternatives |
|---|---|---|
| S | `execution`, `priority` | Sequential or parallel; least recently served or list order. Check within-round parallelism separately from overlap between rounds. |
| S | `runs` | 0 = `max(6, member count)`; otherwise 1–32 turns per round. With A/B/C the automatic cap is 6, not a promise of 6 calls. |
| S | `followUps` | 1; range 1–9,999. Shared automatic round accounting, not a repeat count or a time limit. |
| M | `trigger` | Off/on. Off does not prohibit posts. One unpaused automatic publisher with trigger on can enable the higher limit for the group. |
| S | `replyTiming` | Legacy field: `round complete` or `first publication`. Hidden and not used to delay submissions. Do not use this value to predict delivery. |
| S/M | `addresses` / `direct` | Names and @slots, @ only, or @slots only / on or off. Test a direct address separately from a broadcast. |
| M | `instructions`, `format`, `requireResponse`, `invalid` | Empty public instructions (up to 4,000 characters); structured or plain text; required response off/on; discard or retry once. A required proposal is not permission to publish. |
| M | `drafts` | 1 per member; range 1–10. Review can occur after the repeat step ends. |
| M | `evidence`, `cache` | Tool results off/on/on demand; provider default/none/short/long. Evidence is distinct from a file-read grant. Private requests use no cache retention. |
| M | `compactWithMain`, `compactThreshold` | Manual Main compaction link off/on; independent threshold 35%, range 1–100. Overflow recovery remains separate. Inspect public and private histories independently. |
| M | `thinking`, `output`, `reasoningBudget` | Provider default/low/medium/high; 4,000 (1–131,072); 0 (0–131,072). A separate reasoning budget depends on provider support. Summary generation does not use the ordinary reply cap. |
| M | `timeout`, `privateTimeout` | 600 s public, 120 s private; each 1–600 s. A timeout is not a token limit. |
| M | `reads`, `lines` | 1 read (0–8); 2,000 lines (1–2,000). Check the file grant and current tool set first. |
| S | `paint`, `members`, `nameLength` | Render wait 150 ms (0–2,000); maximum members 10 (1–10); nickname length 32 (1–32). Render wait is not the response timer. |

**Controls outside these fields:** record connection, provider and endpoint, roster order, identity, nickname, pause/resume epoch, publication mode (allow/review/deny), pending drafts, delivery rules for each author→recipient pair, context exclusions, retained history, file grants, management grants, interrupted runs and current branch. Deny publication does not stop requests. Pausing a member is different from blocking the member's posts. For A/B/C check O, P and T to each member and all six directed peer pairs. A rule for A→B does not establish the rule for B→A. Main can quote content that a peer did not receive directly.

## 4. Joint progress states

The IDs below are inventory labels, not new runtime events. Several rows can be active at once. In particular, each member has its own copy of S1–S7.

| ID | State and owner | Entry → exit or reason to wait |
|---|---|---|
| R0 | Plan review / saved | Select and confirm → save plan ID and initial progress; cancel review → no dispatch. |
| R1 | Repeat ready | Active, no outstanding iteration → check stop, total, pending work, queued messages and scheduled compaction. |
| R2 | Repeat dispatched | Set `awaitingAgentStart`, emit `narada:repeat-dispatch`, submit user message → match actual start by ownership. A different run must not consume this step. |
| M1 | Main started | `before_agent_start` classifies repeat, operator, verified post, unverified input or custom message. `agent_start` marks an owned iteration started. Queued steering can be consumed without a new start. |
| M2 | Main generating | Assistant text, tool calls, tool results, more calls, stop, length, error or abort. Record text separately from stop reason. `agent_end` is not `agent_settled`. |
| M3 | Main settled | For an owned repeat exchange, repeat calls `dispatch.settle`; ordinary exchanges use the participants hook. Capture rendered output after the paint wait. Cancellation or missing usable output can suppress delivery. |
| S1 | Participant work admitted | Check current connection, epoch, rest, delivery, exclusions, eligible actors and remaining turns. Queue behind earlier work or skip. A paused or excluded member is not silent. |
| S2 | Participant turn started | Acquire the member's run, start the public deadline, charge eligible automatic work. Record actor, run ID and monotonic start. |
| S3 | Participant model active | Session creation or reuse, history and recall, model call, optional file/tool evidence, continuation or format retry. `toolUse` can mean publish, silence or another operation. It is not proof of delivery. |
| S4 | Participant compaction | Native Pi can compact before `session.prompt()` returns. Track reason, start, end, cancellation, failure, summary usage and overflow retry. Preserve the distinction between a model response and an accepted proposal. |
| S5 | Proposal evaluated | Validate response → silence, invalid, partial report, deny, hold for review, discard or allow. An approved draft can be submitted much later. |
| S6 | Post submitted | Submit to Pi → queued, steered into active Main, starts another Main turn, withdrawn or rejected. Submission is not consumption. Stock TUI posts use custom messages with `triggerTurn: true`. |
| S7 | Participant turn terminal | Completed, silent, failed or abandoned in run history. The UI distinguishes timeout, cancellation, blocked, discarded and draft pending. Check for a late provider result after cancellation. |
| S8 | Round terminal | Finish scheduled work and display usage. Older rounds can still be active in parallel mode. A finished round does not prove that Main consumed all posts. |
| M4 | Extra Main work | A post or operator input can start another Main run. Check whether another participant round is admitted or Main acts alone. An intervening run is not another plan step. |
| R3 | Repeat settlement | Await initial repeat participant work; process queued compaction if applicable. Abort or missing assistant text leaves the step unconsumed. Otherwise save progress and evaluate stop or completion. |
| R4 | Between steps | Check context-threshold follow-up, Pi idle, participant work promises, queued messages and compaction. A 250 ms check can retry dispatch. This wait can occur **after** the previous checkpoint. |
| R5 | End / interruption | Complete, stop marker or cancellation can close the plan. Failure or interruption can leave it open. Reload clears live ownership and stops an active repeat; it does not automatically replay the last step. |

### Two different concurrency rules

- The initial repeat exchange waits for earlier work (`tail`). It uses `scheduler.resume()`. Parallel mode can still run A, B and C together **within** that round. Repeat settlement awaits this work.
- An ordinary exchange in parallel mode can overlap earlier rounds after admission. Each actor waits for its own earlier turn. An A post can therefore cause Main work while B or C is still busy. The ordinary settlement hook does not await all participant work.
- The next repeat dispatch checks tracked `narada:participant-work` promises and Pi's pending messages. A draft waiting for review is not itself an active request. Do not infer the number of active requests from the number of promises.

### What the counters and clocks actually measure

| Value | Starts or advances | Reset or end |
|---|---|---|
| Saved `completed` | Matching plan checkpoint in `settleRepeat` | Resume preserves it; restart starts at zero. A later Main post does not itself increment it. |
| `rounds`, `capacity`, `rest` | First automatic call charges a round. Additional automatic speakers increase capacity or rest. Silence still costs a call. | A repeat exchange clears these three counters. At the limit, `rest` reserves Main-only turns. Ordinary inputs can consume those reservations. |
| Displayed round number | Continuation of a displayed exchange with a reply and remaining rounds | Can restart at 1. Not a plan index, global round ID or count of all active rounds. |
| Public deadline | New `execute()` per scheduled member run, after queue admission; monotonic deadline plus abort timer | Cleared in `finally`. No reset on token output, tool completion, continuation, retry or compaction. New scheduled runs get new timers even within one prompt. |
| Displayed running seconds | Round display starts its timer when a member starts and no display timer is running | Shared while members overlap. A later starter can show more elapsed time than its own run. Not the scheduler deadline. |
| Main duration / usage | Main activity / recorded model responses | Neither measures participant wall time. Displayed output counts do not prove acceptance or publication. |
| Repeat idle monitor | One check per second while cycle is active | 15 eligible idle checks permit retry from a checkpoint or a stop if completion is uncertain. Busy, queued, settling, participant work and compaction waits suppress counting. **Not a watchdog for stuck participant work.** |

## 5. Interaction and inconsistency register

**Confirmed** describes a code path or display limitation. **Open** requires a trace or a controlled test. These are not all defects.

| ID | Status | Interaction and diagnostic question |
|---|---|---|
| I1 | Confirmed | `Round complete` and `No extra side round` are local display decisions. The latter can appear when nobody replied, even with a high limit. Neither means the repeat step is complete. Which owner still holds the step? |
| I2 | Confirmed | The UI uses one elapsed clock per active round display. The scheduler uses a separate deadline for each run. Compare late-starting C with A. |
| I3 | Confirmed | `trigger` is per member, but `roundLimit()` tests whether **any** eligible automatic publisher has it on. Turning it off for B alone does not isolate B from group activity. |
| I4 | Confirmed | `followUps=9999` is not a guarantee of a short exchange. Each automatic speaker can produce another Main input. Count admitted rounds, pending posts and Main-only reservations separately. |
| I5 | Confirmed | `toolUse` and token counts can appear before `session.prompt()` returns. Compaction can delay publication and use the same deadline. Red can mean failed, timed out or cancelled. It does not diagnose compaction. |
| I6 | Confirmed | A failed or timed-out member does not by itself fail the repeat step. Conversely, an unresolved work promise can prevent dispatch and suppress idle recovery. Identify the oldest unresolved promise. |
| I7 | Confirmed | The checkpoint does not certify consumption of every post. On reload, review the last Main result, pending publications and saved plan before replay. |
| I8 | Open | When Pi defers a repeat submission during settlement, does the eventual start still have the expected dispatch owner? Compare it with an intervening custom post, identical text and queued steering. |
| I9 | Open | Does a timeout during summary generation stop the native compaction, restore the correct branch, remove the busy flag and permit the next turn? Check for late writes and duplicate posts. |
| I10 | Open | Does request-only recall cause another threshold check soon after a successful compaction? Compare stored context, actual provider input, summary size and next threshold decision. |
| I11 | Open | Can a pending message require a future Main turn to drain while repeat waits for an empty queue? Identify the consumer, not just the queue length. |
| I12 | Open | Can settings changes, pause, disconnect, branch change or reload leave old callbacks active? Verify connection identity, epoch, runtime generation and plan ID before each write. |

## Implementation review against decisions 1–6

This review compares the existing code with the decisions above. It does not add settings or change runtime behavior. The four relevant test suites passed 283 tests (`repeat-turns`, `native-participants`, `participant-session`, `communication-scheduler`). These tests establish a baseline, not compliance with the decisions. Some tests assert the old behavior.

| Decisions | Reuse | Confirmed difference and check to add |
|---|---|---|
| 1, 2: response and compaction | `participant-sessions.ts` already observes `message_end`, `agent_end`, compaction start/end and successful overflow recovery. `participant-session.test.mjs` checks native summaries and history. | `run()` returns only after `session.prompt()` resolves. The router cannot publish a final proposal while that promise is pending. Hold B's summary open after a valid proposal. Verify one publication before summary completion, no publication of tool requests and no second publication on cleanup. |
| 1a–i, 2a–c: retries | `communication/scheduler.ts` gives each run its own deadline and abort signal. `participants.ts` already handles invalid-format retries and per-actor ordering. | A fixed timer covers the whole run. A format retry is not a timeout retry. Test progress near expiry, late completion, pending input order, one retry, and pause after two failed compactions. Do not charge a retry as a new automatic speaker. |
| 3: readiness | Existing `narada:participant-work`, Pi idle/pending checks and `narada:scheduler-check` identify some activity. | `participants.ts:dm()` calls `activity()` before recipient selection. Manual participant compaction uses the same event. `repeat-turns.ts` and `scheduler.ts` wait on this unclassified work. Thus even an open private editor can block dispatch. Test private work alone and in parallel with a blocking public request. Clearing one must not clear the other. |
| 4: recovery | `repeat-cycle.ts` saves plan ID and completed count. The repeat driver already tracks ownership, abort and assistant text. | `agent_settled` waits for `dispatch.settle` before `settleRepeat` writes the checkpoint. Reload in this interval can leave Main's completed work unrecorded. `session_start` stops the active run. Test reload on each side of both new checkpoints and after explicit pause. Do not infer a final result from intermediate assistant text. |
| 5: equivalent inputs | `participants.ts` already has `address`, `nextRound`, `roundLimit` and `chargeAutomaticCall`. | A repeat dispatch bypasses `address()` and `nextRound()`. `enqueue()` bypasses the rest check, clears `rounds`, `capacity`, `rest` and disallows cross-round overlap for repeat work. Compare the same prompt and prior budget with both sources. Test a direct address that starts no Main turn separately. |
| 6: eligibility and routing | Reuse address recognition, delivery checks, member settings and the operator byline. | `roundLimit()` tests the group, not each additional speaker. The stock TUI post path submits a custom message to Main, not a normal editor `input`. `triggerTurn: false` alone is not privacy: `projectLegacy()` also processes transcript messages. Inspect actual Main model input, including after reload, for a hidden A→B message. Verify that an unaddressed public post still reaches Main once. |

### Remaining questions from the original register

- **I8:** The identical-input test checks ownership, but not every ordering of a deferred submission, steering and intervening post. Trace ownership on standard Pi before changing it.
- **I9:** Native compaction success and overflow retry have tests. They do not prove that cancellation during a delayed summary releases the actor safely. This is the first failure case to reproduce.
- **I10:** Compare actual request size after recall with saved session size. A threshold crossing alone is not proof of a compaction loop.
- **I11:** For every pending message, identify what consumes it. Test a message that needs the next Main turn against the empty-queue readiness condition.
- **I12:** Generation and ownership checks exist. Verify that a late completion cannot publish, clear a newer activity or advance a different plan after reload.

**Decision 7 — Intended recipient checkpoint (agreed, not yet implemented):** For an ordinary prompt, the first checkpoint records Main's completed response. For a prompt routed directly to A, B or C instead of Main, it records that participant's completed response to that step. Do not start Main just to obtain a checkpoint. An input handler returning `handled` is not evidence of a completed response. Apply 4a–4b to the intended recipient. The second checkpoint still requires common conversation readiness.

**Decision 7a — Intentional silence:** When the intended participant deliberately declines to reply, record the first checkpoint as complete with the outcome `intentional silence`. Do not repeat the prompt or pause the cycle. A timeout, failed request or blocked delivery is not intentional silence.

**Decision 7b — Unavailable recipient:** If the intended participant is paused, disconnected or otherwise unavailable, skip that step. Warn the operator and save the reason with the step so that resume does not replay it. Do not record a successful response, redirect the prompt to Main or wait for the participant to return. Continue when the conversation is ready.

**Decision 7c — Delivery prohibited:** If permissions prohibit delivery to the intended participant, skip the step, warn the operator and save the reason. Do not bypass the restriction, redirect the prompt or replay it on resume. Continue when the conversation is ready.

**Decision 7d — Both response attempts time out:** If the intended participant's background retry also times out, record the step as skipped because both attempts timed out. Keep the participant eligible for later turns. Do not pause the cycle or replay the prompt on resume. Update only the original step's outcome. Do not advance the cycle a second time if it already continued under 2b.

**Decision 7e — Restart during a background retry:** Discard the retry and record the original step's outcome as interrupted, not successful. Do not restore the retry or replay the prompt under 4b. Continue from the saved cycle position when ready, subject to the resume and pause rules in 4c–4d. Do not advance the same step twice.

**Decision 7f — Draft awaiting approval:** When the intended participant produces a valid response held for review, record the first checkpoint immediately with the outcome `draft pending`. Do not wait for approval or rejection. Neither action counts as another completed step. If approval causes delivery to Main, apply 3a to that delivery.

## Agreed changes: participant progress (Stage 6)

- **8 — Independent progress indicators:** Track each participant's current operation, elapsed operation time, inactivity time, remaining inactivity timeout, pending input count, retry count and context utilization. Use that participant's own operation start and last measurable progress, not the round display timer. Show a compact status line and expose all seven values in `/participants status`. Distinguish unavailable measurements from zero and inactive timers from expired timers.

- **8a — Status visibility:** Make visibility configurable. By default, keep participant status visible while connected, including between rounds. The operator can instead show status only during activity or failure.

- **8b — Separate response and compaction status:** Show the last response outcome alongside the current compaction state in the compact display and `/participants status`. Preserve the response outcome when compaction starts, retries, fails or pauses the participant. For example: `Astra-A [A] Replied · Compaction failed · Retrying 1/1`. Apply failure styling only to the failed operation.

- **8c — Readiness indicators:** In the compact display and `/participants status`, label each active participant operation `Blocking` if it prevents the next automated prompt, or `Background` otherwise. Use the common readiness extension's classification, including the effective peer setting in 6b. Do not infer it from the operation name or the last response outcome.

## Agreed changes: diagnostics (Stage 6)

- **9 — Persistent, bounded history:** Record participant state transitions, timeout resets, compaction events, retries, delivery and readiness changes. Keep the history across reloads and restarts. Make retention configurable and enforce a storage bound. Store diagnostic metadata only, not message contents, tool arguments, credentials or private conversation text. Diagnostic records must not restore pending work discarded under 1i or 7e.

- **9a — Storage:** Use a separate SQLite database for each Pi session. Keep diagnostic events out of the Main session JSONL file and the participant communication database. Apply the retention and storage limits from 9 to each diagnostic database.

- **9b — Retention limits:** Keep diagnostic events for up to 30 days and limit diagnostic storage to 100 MB per session by default. Enforce both limits. Delete the oldest events first when either limit applies. The operator can configure each limit independently.

- **9c — Storage failure:** Continue conversation execution without waiting for diagnostic storage. Warn the operator, retain unsaved events in a bounded memory buffer and retry storage automatically in the background. Diagnostic failures must not block conversation readiness.

- **9d — Timeout reset summaries:** Group frequent resets by participant, operation, attempt and cause. Record the count and the first and last reset times. Record each timeout separately. Summarize only the diagnostic records; reset the live inactivity timer on every qualifying progress event.

- **9e — Operator inspection:** Show a diagnostic summary in `/participants status`. Use `/diagnostics` for detailed history. Support filters for participant, operation, time interval, cycle, prompt and failure type. Identify prompts by plan and step, not by message content.

## Agreed changes: direct repeat requests (not yet implemented)

- **10 — Restart during compaction before a direct response:** Discard the participant's interrupted request, accumulated inputs, timers and compaction state under 1i. If the repeat step still needs a response, apply 4b. When the cycle resumes and the conversation is ready, submit the original plan prompt as a new request for the same step. Do not restore the combined request or replay other pending inputs. Respect 4c–4d. A completed response follows 4a. An interrupted background retry follows 7e.

- **11 — Direct request queued during background work:** Keep the current repeat step open until the intended participant completes its response or an agreed release rule applies (2b, 7b–7e). Queue acceptance and common readiness alone do not complete the step. Do not block unrelated work. Start the response timer only when the request starts. If inputs are combined, retain the plan and step ID of the direct prompt so the result can be attributed to that step.

- **12 — Manual recovery after repeated overflow (1f):** Before the operator selects an action, show the required and available context sizes in tokens. Show unknown values as `unknown`. Offer three actions: start with a fresh context; discard pending inputs and keep the compacted context; or change the model or context limit and retry the retained request. Keep these actions separate from recovery after compaction failure (1h).

- **12a — Pause after admission:** If the intended participant pauses after accepting a direct repeat prompt but before completing its response, mark the step as skipped and warn the operator. Continue when the conversation is ready. Keep the prompt with the participant's pending inputs for manual recovery, subject to 1i. A later response must not advance the cycle again or change the skipped step to a completed response.

- **13 — Recipient identity:** Save the original participant's persistent identity with each directly addressed plan prompt. Use that identity on every submission and resume, even after a rename. Never redirect the prompt to a replacement in the same slot. If the original participant is unavailable, apply 7b.

- **13a — Existing plans:** If a saved direct prompt has no recipient identity, ask the operator to confirm the recipient once before delivery. Save the confirmed identity. Do not bind the prompt automatically to the current slot occupant.
- **13b — Edited addresses:** If an edit changes the intended recipient, require operator confirmation before saving the new recipient identity with the edited prompt.
- **14 — Peer visibility:** Apply the more restrictive of the sender's and recipient's effective Main visibility settings to each directed peer message. Hidden takes priority over context only. Context only takes priority over delivery that starts a Main turn.
- **15 — Provider error:** On a participant response provider error, release the wait and retry once in the background. If the retry fails, record the failure and skip the response. Do not pause the participant.
- **16 — Invalid format:** If the existing correction attempt does not produce a valid response, record the failure and skip the response. Do not start another attempt or pause the participant.

## Agreed changes: publication and retry outcomes (Stage 2)

- **17 — Publication denied:** Record a valid response as complete even if the publication policy blocks it. Record the denial separately. This differs from denial of input delivery under 7c.
- **18 — Pending draft:** Keep the existing draft. Discard the new draft. Record the completed response and the discard separately.
- **19 — Mixed failures:** Allow one background retry per response across timeouts and provider errors combined. If the retry fails for either reason, record both failures and skip the response. Do not start another retry when the error type changes.
- **20 — Format correction:** Keep the existing format correction allowance separate from the response retry allowance. A correction does not consume a timeout or provider retry.
- **21 — Compaction provider error:** Apply 1b, not 15. Retry compaction once. If the second attempt fails, pause only the affected participant.

## Accepted implementation criteria

- **22 — Compatibility:** Preserve saved sessions, participant settings and repeat plans. Do not require manual migration except for recipient confirmation under 13a.
- **23 — Runtime:** Support unmodified Pi 1.12.0. Do not depend on local runtime patches.
- **24 — Regression tests:** Test each stage before starting the next. Keep existing tests unless an accepted decision changes the expected result.
- **25 — Grothendieck reproduction:** Simulate three parallel Astra participants with `followUps=9999`. Test independent timeouts, delayed compaction and simultaneous failures before any live provider test.
- **26 — Sequence and reports:** Follow the seven stages below in order. After each stage, report changes, test results and unresolved issues.

## Consistency review and accepted implementation plan

This section does not change decisions 1–9. The items below are open questions or verification tasks, not new settings.

### Verification notes

Decisions 10–21 address the original review questions. `participant-sessions.ts` disables native provider retries in both session creation paths. Test mixed failures in both orders. Verify that a denied publication or discarded draft cannot cause a second submission on resume.

### Implementation order

1. **Establish the baseline.** Run T01–T12 with standard Pi 1.12.0 and isolated sessions. First reproduce overflow and restart on both sides of response completion. Verify which progress and cancellation events Pi exposes. Do not assume a timeout identifies the operation that expired.
2. **Separate response and compaction (1–2).** Change `participant-sessions.ts`, `communication/scheduler.ts` and `participants.ts`. Track the participant, operation and attempt. Test final output before delayed compaction, independent timers, one retry, ordered pending inputs, stale events and cleanup. Verify that native overflow recovery cannot also resubmit the same request.
3. **Establish common readiness (3).** Add the independent extension. Replace unclassified waits in repeat and scheduled dispatch. Inspect `work-queue.ts` and `on-context-threshold.ts` for automated submissions. Distinguish new prompts from delivery of work that must finish before readiness. Test simultaneous sources, private work, missing events and confirmed recovery. A pending publication must not wait for its own delivery.
4. **Unify admission and routing (5–6).** Reuse the address parser, settings and permission checks. Compare charges for identical operator and repeat inputs. Test peer overrides, delivery after approval and Main's actual context before and after reload. Verify that hidden traffic never starts Main.
5. **Save progress and recover (4, 7).** Extend `repeat-cycle.ts` and `repeat-turns.ts`. Read existing plans. Identify outcomes by plan and step, not text. Save the first timeout's release before advancing. A late retry can update only its original outcome. Test each checkpoint, explicit pause, restart, identical inputs and the last step. Keep recovery independent of diagnostic storage.
6. **Display and record activity (8–9).** Use the same operation events for status and diagnostics. Test independent clocks, readiness labels, reset summaries, storage limits including SQLite side files, storage failure and recovery. Check that logs contain no message bodies or private data.
7. **Verify the combined changes.** Run the four baseline suites, new failure cases and standard Pi terminal tests. Compare the evidence in section 7 with each expected outcome. Test old saved sessions and both extension load orders. Document any remaining gaps before release.

### Stage 1 baseline results

The four suites in the implementation review passed on Node 24.19.0 with both the package development dependency (Pi 1.10.0) and the installed Pi 1.12.0 release (283 passed, 0 failed, 0 skipped per run). The second run used an isolated source copy with the release's `@earendil-works` packages. Neither run changed the dependency pins. After 16 new tests, both runs passed 299 tests each (0 failed, cancelled or skipped). The simulations use three copies of one local test model, not live Astra calls. They reproduce the timeout symptom, not its cause in the original incident.

| Cases | Evidence from the four suites | Remaining checks |
|---|---|---|
| T01–T03 | Two prompts twice. A alone or all three submitted one post per publisher per step. Parallel tests with `followUps=9999` and a one-second deadline stalled B alone, then A, B and C. Only stalled calls timed out. Late posts did not publish. Each run submitted the next step once. | The test receiver records submissions. It does not prove Main consumed each post. Compare charges across operator and repeat input. |
| T04 | With one turn and least recently served, the order was A, B, C, A. With two turns and list order, A and B ran four times. C never ran. With three turns or automatic selection all three ran. | List order can exclude C indefinitely. This is not a timeout. Preserve the selected priority under 5. |
| T05–T07 | Existing tests cover held drafts, peer restrictions, late writes, cancellation and format errors. | Trace a late approval through Main consumption with mixed publication policies. |
| T08 | Local HTTP provider: Pi recorded a final `stop` before the threshold summary started. The router had not accepted the result at that point. It accepted once after summary release. On overflow, Pi recorded `error` before the summary. Closing the participant driver during the summary prevented native retry. A fresh driver received the explicitly resubmitted prompt once without old history. | This is driver replacement, not whole-process recovery. Test cancellation and failure of concurrent summaries. |
| T09–T12 | Existing tests cover idle and scheduled compaction, input ownership, reload, interrupted steps, threshold order and delayed participant work. | See the terminal, branch and final-step results below. Test the new readiness rules in stages 3 and 5. |

### Additional Stage 1 integration results

- **T01, T10:** The unmodified Pi 1.12.0 terminal sent all three replies to the local Main provider. Each reply appeared once in the inspected user history without the display byline. The terminal restored the three author labels after restart. Three repeat prompts reached Main once each despite intervening publications.
- **T08:** Three participant sessions reached the summary request concurrently. The driver recorded three final responses but accepted none before summary release. Two summary providers returned errors and one succeeded. All three response calls then completed. Only C recorded summary usage. Response success alone cannot establish compaction success.
- **T11:** Closing Pi before Main replied left the cycle at 0/1. Manual resume submitted the step once. In a separate run, a forced process exit after Main's final response but during a participant call left that response in the saved branch. The resume screen still offered the step at 0/1. The test did not confirm replay. Replace this baseline expectation under 4a when the separate checkpoint exists.
- **T11 branch changes:** The repeat harness switched branches during Main processing, participant work, queued Main input and scheduled compaction. After late completion callbacks and a 30-second simulated clock advance, no old prompt was submitted and no late cycle checkpoint was written. These are extension event tests, not terminal branch navigation tests.
- **T12 final step:** With Main input still queued, the repeat driver saved a closed plan immediately after the final response. Processing the queued input did not add another checkpoint. This is premature closure under decisions 3a and 4. Change the baseline assertion in stage 5 to require a response checkpoint first and conversation completion only after the queue drains.
- **Terminal cleanup:** The original forced exit produced `AttachConsole failed`. The crash case now uses WinPTY and disposes its output worker. Other cases retain ConPTY. The Pi 1.12.0 terminal probe exited 0 with no helper error.

Stage 1 establishes current behavior, not compliance. The exact operation at expiry in the original incident remains unknown. Carry the mixed-policy, charging and recovery checks above into the corresponding implementation stages.

The scheduler aborts each signal on cleanup. `Turn closed` is not evidence of a timeout. The simulations check `Turn timed out` separately. Do not use a signal's aborted flag alone for diagnostics.

### Stage 2 results — public responses and compaction

This update supersedes the fixed public deadline in the baseline. Each scheduled public turn now has an inactivity deadline. Response and automatic compaction use separate settings (600 seconds each by default). Change the latter under **Compaction → Automatic compaction inactivity (seconds)**. A new phase invalidates the previous progress callback. The scheduler uses a monotonic clock. Output, reasoning, tool argument fragments and successful stage transitions can extend the active deadline. The display distinguishes `compaction timed out` from `timed out`.

The public router uses Pi's `agent_end` boundary. The session driver defers the threshold check result until the router has processed the proposal. The router then starts a separate summary. The normal `Turn closed` signal does not cancel this summary. A valid proposal can have a completed run receipt and a separate publication disposition. A tool request is not an accepted proposal.

A public response timeout or provider error allows one background retry of the original request. Format correction has a separate allowance. A summary has one retry. A second failure pauses only that participant. Pending work stays in memory. The scheduler checks delivery and context restrictions again before it submits combined inputs. For overflow, the driver stops native recovery before Pi sends another request. It restores the previous branch. The router includes the interrupted input once after successful compaction. A second overflow pauses the participant.

Verification: the four regression suites passed 311 tests on each of Pi 1.10.0 and unmodified Pi 1.12.0. Seven additional cache and equivalence tests passed on each version. TypeScript checks passed on both. The standard Pi 1.12.0 terminal probe exited 0. Tests used simulated providers, including an HTTP stream. They covered detached summaries, cancellation and retry, both orders of mixed response failures, format correction, stale callbacks, pending input order, permission changes, pause and resume, and suppression of native overflow retry. The summary clock also applies to explicit, idle and Main-linked participant compaction.

Limits: a summary retry waits for Pi to release the previous operation after cancellation. The HTTP cancellation test passed. It does not establish that every provider honors cancellation. The terminal probe still reproduces the interrupted-step checkpoint defect. These checks do not establish the original Grothendieck timeout cause.

### Stage 3 results — common readiness

`extensions/readiness.ts` owns the check, status, warnings and `/readiness`. The package loads this extension. For individual installations, load it with the prompt sources. `extensions/readiness-client.ts` provides the event interface. Repeat and traversal, scheduled prompts, the optional work queue and context follow-ups check readiness. A reservation prevents another automated prompt from using the same idle interval before Pi reports `agent_start`. Delivery to Main does not need a reservation.

The observer checks the activity reports every second and before admission. A report that omits an operation confirms its completion. A missing report does not. The operator must confirm manual removal of a stale record. `/readiness warn MINUTES` saves the interval on the current branch. The default is 30 minutes. A warning does not cancel work or force a submission.

Verification: 356 tests in ten suites passed on each of Pi 1.10.0 and unmodified Pi 1.12.0. No tests failed or were skipped. Both TypeScript checks passed. Tests covered the six conditions, both registration orders, concurrent reservations, missing events, owner silence, confirmation, private work, deferred context checks, queue wake-up and a background retry that produced a post. The standard Pi 1.12.0 terminal probe passed with the readiness extension loaded. It reproduced the known Stage 5 checkpoint defect.

### Stage 4 results — admission and routing

These historical results describe the previous shared admission rule. Decisions 5 and 5a above supersede that rule for scheduled repeat steps. Additional rounds check each participant’s auto-reply setting. A direct Main address permits one exception. The same address recognition function handles operator, repeat, Main and peer text. A structured publication recipient takes priority over text. Cycle plans can store the intended recipient identity for each direct prompt. The router does not submit a direct prompt to Main.

The conversation settings are `peerAddress` (on), `peerBlocking` (off), `peerVisibility` (hidden) and `audience` (Main and peers). Participant settings override the defaults. The router checks recipient restrictions and uses the more restrictive visibility before Main delivery. Hidden peer messages use an operator notice, not a Pi message. A peer request occupies only the recipient. Later eligible inputs for a busy recipient wait for that recipient. A different participant can proceed.

Verification: 378 tests in ten suites passed on each of Pi 1.10.0 and unmodified Pi 1.12.0. Both TypeScript checks passed. Tests compared Main-only reservations and history in sequential and parallel execution at limits 1 and 2. They also covered direct repeat requests, renames, individual triggers, approval, peer settings, busy recipients and the three visibility modes. The standard Pi 1.12.0 terminal probe passed. The hidden test text was absent from Main provider requests and the saved session across process restart.

Open for Stage 5: record the actual outcome of a direct request, including deferred work, instead of treating completion of the scheduling task as proof of a response. Verify recipient recovery for old and edited plans. The terminal still reports 0/1 when Main finished but participant work was interrupted. Verify final closure with queued Main input.

### Stage 5 results — active sequences only

The operator excluded recovery of interrupted sequences. This change supersedes the earlier requirement for automatic recovery. No new restart, replay or pause-and-resume mechanism was added. The existing manual commands remain available. No operator session was resumed.

The first record identifies the plan, step and recipient outcome. Main records a final response before participant work. A direct request uses the publication ID through deferral and combined delivery. Intentional silence, delivery restrictions, unavailability, the exchange limit and a pending retry have separate outcomes. A background retry writes its result separately for the original plan and step. It cannot change the cycle position. The conversation record waits for common readiness, including queued Main input. This corrects the T11 and T12 observations above for active runs.

Verification: 385 tests in ten suites passed on each of Pi 1.10.0 and unmodified Pi 1.12.0. Both TypeScript checks passed. Tests included identical direct prompts, a deferred request, two timeouts, a late retry, denied delivery, a paused recipient, a provider error and queued input with a stop marker. The standard Pi 1.12.0 terminal test confirmed that reopening the test session did not submit the interrupted prompt. A separate new cycle saved Main’s response before participant work finished. The conversation was still open when the test process stopped.

### Stage 6 results — participant activity and diagnostic history

Each participant has independent operation times. The display retains the last response during compaction. The display and the readiness check use the same rule for blocking work. Set `statusVisibility` to `connected` (default) or `activity or failure`. Set `diagnosticDays` to 1–3,650 (default 30) and `diagnosticMB` to 1–1,000 (default 100). All three settings apply to the session.

`/participants status` shows live measurements and storage counts. `/diagnostics` reads the session's SQLite history. A worker writes batches, applies both retention limits and retries after a storage failure. It does not control readiness. Reset summaries contain the cause, count and first and last times. A failed compaction attempt has a fixed category, not an exception message. An unclassified error is `unknown`. A reported request timeout is different from an inactivity timeout.

Verification: 391 tests in 11 suites passed on Pi 1.10.0 and again on unmodified Pi 1.12.0. Both TypeScript checks passed. Tests covered independent clocks, visibility, readiness, reset groups, two compaction failures with the original plan and step, concurrent database writers, retention, file size, storage recovery and private data. The package dry run included the worker. The Pi 1.12.0 terminal test read the saved diagnostics after a restart and did not replay the interrupted prompt.

The Grothendieck session did not record the causes of the earlier failures for A and C. Missing compaction usage does not identify a cause. These results do not establish the cause of the earlier three timeouts. No interrupted operator sequence was resumed.

### Stage 7 results — combined checks

The 11 suites, including the four baseline suites, passed on Pi 1.10.0 and unmodified Pi 1.12.0. Each run had 394 passes, no failures and no skipped tests. Both TypeScript checks passed. The standard Pi 1.12.0 terminal test passed with participants first and with repeat first (`--stock-display --repeat-first`). The tests used local providers and isolated sessions. The round heading and normal replies use plain text. Token counts for normal replies use the muted color.

| Cases | Evidence and limits |
|---|---|
| T01–T04 | Tests checked prompt order, queue ownership, independent progress, round reservations and speaker selection. The terminal sent each of three prompts once despite intervening replies. List priority can still exclude C. A setting of 9,999 was tested, not 9,999 live rounds. |
| T05–T07 | Tests checked held drafts, approval, direct delivery, permission changes, identical inputs, silence, limits, failures, cancellation and retries. The terminal did not send hidden peer text to Main. The records do not prove a complete proposal-to-consumption trace for every delivery. |
| T08–T09 | Tests checked detached summaries, overflow, failed attempts, pending inputs and separate timers. The HTTP and simulated providers do not establish cancellation behavior for every provider. |
| T10–T12 | Tests checked branch changes, stale dispatches, delayed work and final queue drainage. Old open and closed plans without recipient or phase fields displayed the saved count without changes or replay. The terminal did not replay an interrupted prompt. A separate test saved the Main response while the conversation remained open. |

Section 7 describes evidence to collect, not a complete production trace. Exact cross-log timing, tool names and the run-to-exchange link are unknown where there is no corresponding event. The tests did not reconstruct the Grothendieck incidents. No live session was resumed or migrated for these checks.

## 6. Reproduction matrix for O + P + A + B + C

Use an isolated session, deterministic model responses and a fake clock where possible. Use two different prompts, two cycles and a low round limit first. Record the event order, not only the final screen. These are test cases to run, not claims of test coverage.

| Case | Change one condition | Check |
|---|---|---|
| T01 | All silent; then A only; then all publish | Four owned plan steps in order. Compare submitted, consumed and pending posts. |
| T02 | Sequential vs parallel; delay B, then C | No concurrent turns for the same actor. Record any overlap between rounds and each deadline. |
| T03 | All triggers off; A only on; all on. Limits 1, 2, then a bounded simulation of 9,999 | Compare actual charges, remaining display, Main-only turns and next checkpoint. |
| T04 | `runs` 1, 2, 3, 0; switch priority | Distinguish unscheduled, queued and silent. Check for starvation. |
| T05 | A allow, B review, C deny; approve B after a checkpoint | No wait for draft approval. Check which Main run consumes B's late post. |
| T06 | Direct address B, block A→C, exclude T for B, then use unverified input | Verify per-recipient delivery and recall independently. No fabricated author. |
| T07 | A silent, B retries, C asks for evidence; then force length, provider error and cancellation separately | Record each call, outcome and charge. Do not classify every red state as timeout. |
| T08 | Only A crosses threshold; then all cross. Delay or fail one summary | Compare response arrival, native prompt return, publication, timeout and next-turn recovery per member. |
| T09 | Main manual, scheduled, threshold, overflow and idle compaction separately; toggle `compactWithMain` | Record which histories compact, which gate holds dispatch and whether the next step starts once. |
| T10 | A post during settlement; B and C post identical text; O steers or withdraws input | One owner per consumed input. No extra plan step or missing post. |
| T11 | Pause/resume C, interrupt B, disconnect, reload or switch branch at S3, S4, S6 and R4 separately | No stale submission. Reconcile saved count and interrupted runs before manual resume. |
| T12 | Hold a work promise, a queued message or a threshold follow-up separately | Name the blocked owner. Release it and check for exactly one next dispatch. Test the last step separately. |

## 7. Evidence to collect for each reproduction

1. Snapshot the plan ID, branch, saved count, dispatch generation, effective settings and each member's stable identity. Record the Pi and extension versions.
2. Trace Main start, owner, message consumption, end, settlement, pending count, idle flag and compaction reason. Distinguish repeat, operator, post, steering and threshold inputs.
3. For each participant record exchange ID, round ID, actor, run ID, queue entry, start, configured deadline, each call phase, tool **name**, compaction start/end/error, prompt return, cancellation reason and cleanup completion.
4. Link proposal → approval → submission → actual consumption → resulting Main run. Record outstanding work and the reason for each checkpoint or wait. Use monotonic time for durations and UTC for cross-log correlation. Do not log prompt bodies, tool arguments, credentials or private messages.
5. Compare `/repeat-status`, `/participants status`, the round display, the branch's `narada:cycle-plan-v1` and `narada:cycle-progress-v1`, `repeat-turns-state`, participant usage notes and run history. Current records do not contain all the events above. Mark absent evidence **unknown**, not zero.

### Source map

- [Plan and checkpoint](extensions/repeat-cycle.ts): `savePlan`, `checkpoint`, `latest`, `position`.
- [Repeat driver](extensions/repeat-turns.ts): `watchCycle`, `dispatchNext`, `holdCycle`, `afterSettlement`, `settleRepeat` and Pi hooks.
- [Settings](extensions/participant-settings.ts): `fields`, `effective`, `modelLimits`.
- [Exchange and routing](extensions/participants.ts): `roundLimit`, `chargeAutomaticCall`, `enqueue`, `publish`, `finishExchange`, `before_agent_start`.
- [Scheduler](communication/scheduler.ts): `execute`, `parallelRound`, queue and run admission.
- [Participant sessions](extensions/participant-sessions.ts): `configureThreshold`, `run`, compaction events and cleanup. [Tool access](extensions/participant-files.ts).
- [Round display](extensions/participant-progress.ts), [usage](extensions/participant-usage.ts), [threshold follow-up](extensions/on-context-threshold.ts), [idle compaction](extensions/idle-compaction.ts).
- Existing tests to extend: [repeat](test/repeat-turns.test.mjs), [native participants](test/native-participants.test.mjs), [scheduler](test/communication-scheduler.test.mjs), [standard Pi terminal](test/participant-routing-conpty.mjs).
