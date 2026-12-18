# Participant context policy

## Decision

Which messages does the system put in one model request? Set the policy for one model participant in one room. Use stable room and participant IDs. Main is the existing Pi conversation. The extension records eligible messages and rendered tool previews for side participants.

## Operator interface

For native Pi, use `/participants context A show` and the other actions below with the prefix `/participants context A`. Main is implicit. P identifies the primary assistant. T identifies rendered tool text. Use `/participants context A exclude T` to omit tool rows from requests to A. The examples with a room number refer to the previous multi-room interface.

```text
/context 1 A show
/context 1 A window 8
/context 1 A exclude B
/context 1 A include B
/context 1 A reset
```

- `show` displays the room, the model, the effective message limit, the excluded authors, and the number of pending messages that the filter omits. Do not display message bodies.
- `window N` sets the maximum number of messages in one request, including new messages. Accept whole numbers from 1 to the scheduler limit (normally 32). A window of 1 gives the model one new message and no earlier history.
- `exclude B` omits B's messages from A's requests in this room, including new messages. `include B` removes that exclusion. A can also have its own earlier replies excluded.
- `reset` restores the scheduler limit and clears all author exclusions for this model in this room.

Only the operator can inspect and change these settings. Reject unknown rooms, unknown authors, non-model targets and invalid arguments. A linked room does not inherit settings. Store edits in the workspace journal. Reopen the workspace paused.

## Selection and execution

1. Read the participant's current member transcript for this room. Never read the complete publication log as a source of message bodies for a request.
2. Remove excluded authors before counting messages. A message that the model wrote cannot start a turn. It can supply history unless excluded.
3. Find the oldest eligible message from another author that has no run input receipt for this model. If there is none, do not start a run. An excluded message alone must not cause a retry loop or consume a run.
4. Starting at that message, take up to the effective window size in publication order. If there is space, prepend the nearest eligible earlier messages. Do not skip older pending messages to show the latest ones.
5. Record exactly the selected publication IDs in request order at run start. Validate the selection against the current policy and membership in that transaction. If either changed, rebuild the selection before calling the provider. A policy edit cannot retract a request that has already started.
6. Give the adapter only the selected messages. Keep the existing system instructions, participant identity and accessible room list. No other message history or hidden summaries are available. Count messages, not tokens.

Policy edits do not change transcripts, delivery receipts or previous run inputs. They do not start provider calls. An excluded message has no new run receipt. If the operator removes the exclusion, previously omitted messages can become pending again. Show the number affected before the operator confirms `include` or `reset`. A subsequent resume or normal scheduling cycle can process them. Apply the existing run budget.

## Implementation and verification

`communication/context.ts` selects messages. `communication/scheduler.ts` applies the settings and exposes operator controls. `communication/sqlite.ts` records the run inputs in the same transaction as the selection. The first context edit upgrades the workspace to version 3 so that older clients cannot ignore the policy. An operator must repeat an `include` or `reset` command if it makes omitted messages pending.

`test/communication-context.test.mjs` checks request order, run inputs, changes during a turn, invalid settings and restart. The Pi terminal test in `test/participant-routing-conpty.mjs` with `--participants` checks the provider request bodies and the confirmation step with scripted providers.

## Acceptance checks

- With default settings, reproduce existing scheduler inputs and order.
- Give A a window of 1 and B a window of 8 in Main. Verify the exact provider requests and durable run inputs. Check a second room for the default window.
- Exclude B for A. Verify that B's message remains in A's member transcript but does not start A or appear in a later request to A. Check the reverse direction separately.
- Exclude A's own earlier replies. Verify that other eligible history fills the window. Exclude all authors and verify zero requests and no budget use.
- Queue more messages than the window. Verify oldest-first processing. Remove an exclusion and check the affected count, confirmation, and subsequent processing without repeating a consumed input as a trigger.
- Change the policy during a run. Verify that the next request uses the new settings. Restart and verify settings, input receipts and paused state.
- Reject invalid edits without a write. Check that a model cannot inspect or change policy. Verify that an include or reset cannot introduce a message absent from the member transcript.
