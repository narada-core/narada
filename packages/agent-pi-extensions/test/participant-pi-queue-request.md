# Pi extension API request: identify and order accepted inputs

Status: Local proposal for decision B. Not sent to the Pi maintainer. No change to Pi is authorized.

## Reproduce on Pi 1.10.0 and 1.11.0

Use the local mock provider. From `packages/agent-pi-extensions`, set `PI_CLI` to the CLI for one version. Run each case separately. Repeat with the other version.

```sh
for name in review-duplicate-dequeue-during-compact review-follow-during-compact origin-peer-denied; do
  PI_PAIR_CASES="$name" node test/participant-routing-conpty.mjs "$PI_CLI" ../../node_modules/.pnpm --equivalence
done
```

1. **Identity.** Hold a manual compaction. Submit text through the editor or approve A's draft with the same text. Submit a boundary line and an identical editor line. Queue an identical native follow-up, restore it to the editor and clear it. Finish compaction. The two accepted copies reach Main at user indices 1 and 3. The `input` hook reports `extension` twice in **both** runs. The extension uses `sendUserMessage` to release held editor input and participant posts. The source field identifies the API path, not the author.
2. **Order.** Hold a manual compaction. Submit the first text as above. Queue a different native follow-up. Finish compaction. The follow-up reaches Main at user index 1. The earlier input arrives at index 2. The six Main requests match across senders, but both orders are wrong.
3. **Delivery.** Deny A → B and permit operator → B. Submit identical text through each path. Before the safeguard, B received the text in requests 2 and 3 in both runs. Now only the typed run delivers the text to B. This safeguard also blocks an authorized third participant's extension input to B. A source of `extension` does not identify which participant published a post. Verified receipts are still necessary.

## Interface evidence

Paths are relative to `@earendil-works/pi-coding-agent/dist`. Line numbers refer to 1.10.0 / 1.11.0.

- `core/extensions/types.d.ts`: `InputEvent` (953 / 961) has text, images, source and streaming mode. `BeforeAgentStartUserEvent` has the expanded prompt and images. Neither event has a common submission ID. `sendUserMessage` (1335 / 1343) returns `void` and accepts delivery mode and template expansion options. `hasPendingMessages()` reports a boolean, not queue membership.
- `core/agent-session.js`: `sendUserMessage` sets source to `extension` (2098 / 2132). It does not identify the publishing participant.
- `modes/interactive/interactive-mode.js`: `queueCompactionMessage` (4157 / 4185) and `flushCompactionQueue` (4172 / 4200) manage terminal input separately. The extension has no public method to insert a literal submission into this queue. Native dequeue does not withdraw extension-held messages.
- `session_before_tree` can cancel navigation. It cannot identify a submitted message or change queue order.

## Source locations for decision B

The operator authorized the Pi changes. The local source snapshots are in `/tmp/decisions.fG3Z5g/pi-1.10.0` and `/tmp/decisions.fG3Z5g/pi-1.11.0` (Git Bash). They come from the `earendil-works/pi` release tags `v1.10.0` and `v1.11.0`. They are not active installations. Paths below start at `packages/coding-agent/src`. Line numbers are for 1.10.0 / 1.11.0.

| Boundary | File and line | Required check |
| --- | --- | --- |
| Extension submission | `core/agent-session.ts` 2619 / 2652 | Bind the submitting extension before the first asynchronous operation. Do not use the source string as proof of authorship. |
| Input and start | `core/agent-session.ts` 2182 / 2215 and 2066 / 2099 | Track the same receipt through prompt expansion and delivery. |
| Steering and follow-up | `core/agent-session.ts` 2450 / 2483 and 2466 / 2499 | Retain the delivery mode for each accepted item. |
| Terminal queue and drain | `modes/interactive/interactive-mode.ts` 5101 / 5132 and 5119 / 5150 | Keep acceptance order for editor input, publications and native follow-ups. |
| Terminal withdrawal | `modes/interactive/interactive-mode.ts` 5044 / 5075 | Invalidate withdrawn receipts before restoring text to the editor. |

## Local queue and remaining Pi work

`communication/submissions.ts` implements the ordered buffer. Run `node --import tsx --test test/submissions.test.mjs`. The host owns the queue. Give each submitting extension a separate port. Keep its author map private. A copied receipt ID is not proof of ownership. Keep receipt objects out of provider messages. Take only a contiguous prefix of the same delivery mode. On overflow, return the same items to the front. On withdrawal, invalidate the receipts before restoring editor input. Do not restore literal extension text as an executable editor command. Close the queue when the session or branch changes.

`extensions/participants.ts` uses this buffer only for the literal input it holds during compaction. The current `sendUserMessage` call ends tracking at `handedOff`, not `consumed`. Pi must own the shared queue and return the original receipt through delivery events before the extension can authenticate a post. Do not treat a local handoff, an `extension` event or an identical prompt as proof of consumption.

## Manual compaction patch for the two source tags

Use [pi-manual-compaction.patch](../patches/pi-manual-compaction.patch) on a clean local copy of `v1.10.0` or `v1.11.0`. From the Pi source root run `patch --dry-run --fuzz=0 -p1 < PATH_TO_PATCH`. Then repeat without `--dry-run`. Do not apply the patch to an installed release. Build the local copy before you run the terminal tests.

The patch adds a terminal capability for `pi.sendUserMessage` during manual compaction. Narada passes `expandPromptTemplates: false` and a `compactionCurrent` callback. The terminal keeps the acceptance position with native follow-ups. It checks the callback before dispatch and does not restore extension text to the command editor. It waits for preflight, not a complete response, before it accepts the next item. A pending follow-up must finish before a later steering input can pass it. A cancelled summary does not cancel a publication.

The manual patch alone does not verify the author. Apply [pi-submission-receipts.patch](../patches/pi-submission-receipts.patch) next, with the same commands. The second patch extends the terminal queue to automatic compaction. Pi creates a new object for each submission. It passes that object to the caller before input processing. Narada binds its own receipts to the active participant and connection. The receipt follows the input to `before_agent_start` or to the queued `message_start` event. A weak map links the receipt to the actual Pi message, not its text. Neither the receipt nor the participant ID enters a Main request. A withdrawn extension message does not go into the command editor. These changes apply only to the local builds. The local buffer remains available on unpatched Pi.

### Withdraw pending posts

Apply [pi-submission-withdrawal.patch](../patches/pi-submission-withdrawal.patch) after the receipt patch on the local 1.11.0 source tree. Build both `packages/agent` and `packages/coding-agent`. The third `onSubmission` argument withdraws only the associated receipt during preflight or while queued. The agent removes the actual message object, never a text match. The extension invalidates held compaction posts with the same participant signal. The SDK check below also exercises withdrawal of one of two identical steering and follow-up messages.

### SDK shutdown check

From `packages/agent-pi-extensions`, run `node test/participant-sdk-disposal.mjs PATH_TO_ISOLATED_BUILD/dist/index.js` for each version. The test uses a local HTTP server. It holds the first response until disposal. The server must receive zero requests for disposal during preflight and one for disposal during a response, with or without queued input. The test also checks `await session.abort()` before disposal. A queued receipt must report `replaced`. A disposed session must reject new submissions.

The second patch stops the session run loop before it aborts the transport. This prevents an extra continuation for queued input. This check does not establish exactly-once delivery after a network failure or process termination.

## Requested behavior

- Give each accepted submission a unique, session-bound receipt. Associate it with a trusted submitting extension. Let that extension bind its own participant identity privately. Do not accept a claimed author from user text or expose the receipt to models.
- Carry the receipt through input, steering, follow-up, actual delivery and cancellation. Report which submissions a turn consumes, including batched input and retries. Do not reuse a receipt for restored and resubmitted text.
- Provide one public submission path for literal text during compaction. Preserve acceptance order across editor and extension submissions when the queue drains. Retain delivery mode. Never interpret participant text as a local command.
- Distinguish cancellation of compaction from withdrawal of input. Report withdrawal, rejection and session replacement. Do not transfer queued input to another branch or session.

Verify with the cases above, two publishers with identical text, both queue orders and overflow retry. Keep receipt data outside all provider bodies. The extension must still enforce recipient permissions. Decision C requires the actual author for authorized delivery. Report any resulting difference in Main requests.
