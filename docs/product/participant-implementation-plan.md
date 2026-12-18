# Participant management in Pi

Main is the existing Pi conversation. Side participants publish replies automatically on each new connection. The operator can enable review for individual participants. Names are conversation context, not automation triggers. Only the participant menu can grant optional file reads. See the file access limits in the package README. Use `/participants connect` to select a side model and `/participants disconnect` to remove the side participants. See [Participant management](../../packages/agent-pi-extensions/README.md#participant-management) for the full command list.

From `packages/agent-pi-extensions`, run `node test/participant-routing-conpty.mjs <Pi-dist/cli.js> <pty-dependencies> --participants` to test the native commands and the delivery of rendered tool previews.

Native verification: Pi 1.10.0 ran a live greeting with GPT-6 Luna as primary and GPT-6 Sol as A. Approval published the labeled reply in the existing conversation. The scripted Pi test checks automatic publication without review, denial, delivery and context filters, and disconnect. The sections below describe the earlier prototype, not the current interface.

## Historical prototype plan and evidence

## First result

Andrey and two independently configured models (A and B) can talk in Main. Each can also create a linked conversation, choose its members, and send a message there. A conversation can have one or more members. The first test uses three participants. The domain has no three-person limit.

Pi hosts the operator interface. A and B use the same model adapter. The native Pi assistant is not a fourth participant. Do not send prototype input to the native assistant.

## Decisions

- Models can start discussions and send messages without approval for each action. The operator can pause automatic execution.
- The operator can inspect a conversation as a nonmember only with explicit observation permission. Observation does not grant membership, permission to send, or access for a model.
- A link does not transfer history, membership, observation permission, or model context. A child can have another child. The creator selects the members, including itself. To make a personal conversation, select only the creator.
- A participant can publish a conclusion in another conversation it belongs to. This is an explicit action, not automatic forwarding. Access controls cannot guarantee that a model will never repeat information it has seen. Test the isolation of inputs separately from the content of authored messages.

## Keep the records separate

| Owner | Records | Derived views |
| --- | --- | --- |
| Communication | Authorship, publication, delivery, conversation creation and links | Transcript, replies, available messages |
| Participation | Participant identity, membership changes, observation grants and revocations | Allowed reads and actions |
| Execution | Model runs, input references, outcomes and limits | Pending turns, failures, pause status |
| Pi | Local display and destination choices | Selected or combined transcript |

Use one local SQLite file for the first implementation. Keep the record types and write operations separate. Use transactions where an operation changes more than one record. Do not create a universal event format or copy Pi transcripts into the database. Use stable IDs and explicit references across boundaries. Retain source order. A combined display order is not evidence of causation.

Do not change `turn-watcher`, NARS, Site inboxes, task management, or knowledge storage. Consult `packages/agent-pi-extensions/extensions/watcher-session.ts` for independent session setup only. Do not inherit its review rules, reply truncation, or storage.

## Minimum behavior

1. Bind each operation to the authenticated local actor or configured model adapter. Do not accept an author ID from model output. Use the same checks for the UI and model operations: list, read, create, send, invite, leave.
2. Store the authored text once. A publication references the message and one destination. Record eligible recipients at publication. Delivery means the message is available to that recipient, not that they read it or that a provider received it. A retry with the same operation ID must not publish twice.
3. Check current permissions on every read and before each send. New members receive new publications only. Leaving stops further access. Do not reveal inaccessible titles, links, or messages in projections. Apply observation grants separately. Start with observation off and label observed content.
4. Build model input from the selected conversation, not the operator display. Keep model state separate by participant and conversation. Start with fresh requests from bounded, permitted history. Record the input publication IDs for each run. Do not reuse hidden model history across conversations. Allow explicit sends to another permitted destination, with no automatic transcript transfer.
5. Give models only communication operations and a way to finish silently. No shell, files, or unrelated tools. A delivery can make a model eligible to run. It does not require a reply. Never schedule a model from its own publication.
6. Start with one model run at a time. Give eligible participants turns in fair order. Combine pending deliveries for the same participant and conversation. Limit each run by time and number of actions. Start with six automatic runs across all linked conversations per operator send or explicit resume. Model actions cannot reset the limit. At the limit, show pending work and pause. Reading, observing and replaying history never start runs.
7. Open a dedicated prototype view with its own input. Show the destination before submission. Allow a combined view without changing the destination. Label each row with the author and conversation. Do not use the native Pi transcript as storage or send a displayed message back to a model.

## Build and verify in order

- [x] **1. Prove the routing boundary.** Use a disposable Pi extension and two fake model adapters. Verify that prototype input bypasses the native assistant, that the two inputs differ when permissions differ, and that closing the view restores normal Pi input. Stop if isolation fails.
- [x] **2. Implement domain operations and projections.** Use deterministic in-memory tests first. Cover Main, nested links, one-member notes, a model-only pair, a fourth simulated participant, observation, revoked access, and rejected sends. Test duplicate operation IDs.
- [x] **3. Add persistence.** Reopen SQLite and reproduce each permitted view. Verify that replay creates no sends or runs. Mark interrupted runs for operator review instead of automatically repeating them.
- [x] **4. Add bounded participation.** Use scripted models to test silence, disagreement, new conversations, cross-conversation sends, failure, pause, and resume. Two models that always reply must stop at the shared limit, even if they create new conversations.
- [x] **5. Connect Pi and two real models.** Select each provider and model explicitly. Show where message content will go before activation. Run the demonstration below. Verify model inputs by publication ID, not by inference from replies.

## Phase 1 evidence

From `packages/agent-pi-extensions`, run `node test/participant-routing-conpty.mjs <Pi-dist/cli.js> <directory-with-pty-dependencies>`. Install `node-pty` and `@xterm/headless` in the dependency directory.

The test loads `test/fixtures/participant-routing.ts` in an isolated Pi process. It checks the exact inputs of both fake adapters after sends to Main, With B, Notes, and Main again. The local native provider received no participant requests. After Escape, it received one control prompt with no prototype text. This verifies modal input routing, not production permissions, persistence, or real model execution.

## Phase 2 evidence

From `packages/agent-pi-extensions`, run `node --import tsx --test test/communication.test.mjs` and `pnpm typecheck`. Seven tests passed. The `communication/` modules have no Pi or model dependencies. The host binds actors and controls explicit observation grants. A grant permits inspection of the room's history until revocation. The member view never uses the observation grant. Leaving and rejoining starts a new delivery window. The last member cannot leave in this version.

## Phase 3 evidence

From `packages/agent-pi-extensions`, run `node --import tsx --test test/communication*.test.mjs` and `pnpm typecheck`. All 11 tests and the TypeScript check passed. `communication/sqlite.ts` exports `openWorkspace(path, operator)`. Use one local execution host per database. The host must close the handle when it stops. The file contains plaintext messages and must stay in private local storage.

Each operation appends one ordered batch inside a write transaction. Model run starts and outcomes use separate tables. Reopening the file reproduces the same views and operation receipts. A child process exited after publishing but before recording a run outcome. On restart, the publication appeared once and the run had status `needs-review`. Reopening did not retry it. A forced SQLite write failure also left no partial operation. Phase 4 must not schedule unresolved runs automatically.

## Phase 4 evidence

`communication/scheduler.ts` exports `createScheduler`. Start one scheduler per workspace. It starts paused. Call `resume()` after activation and use `scheduler.send()` for operator messages. A new operator send replenishes the six-run budget unless manually paused. A retry does not. `pause()` cancels the active turn and retains other pending work. A model cannot reset the limit. Each turn permits up to eight communication actions and uses at most 32 messages from one room. The default timeout is 30 seconds. Adapters must honor the abort signal to cancel provider requests. The scheduler revokes the turn's access even if the adapter ignores cancellation.

All 18 communication tests and the TypeScript check passed. Seven scheduler tests cover disagreement, a private exchange and public conclusion, silence, fairness, bounded input, limits across new rooms, failure, timeout, pause, concurrent operator submissions and recovery. Phase 5 must provide real provider adapters and operator controls. It must not expose the host's pending job list or run log as model context.

## Phase 5 evidence

The Pi extension is `extensions/participants.ts`. The model adapter is `communication/model.ts`. See the package README for commands and storage boundaries. All 68 package tests and the TypeScript check passed.

In the prototype test, the local providers exchanged private messages, the operator observed and revoked access, B received a private operator message, and the operator created a personal note. A native control prompt contained no prototype content. Restarting Pi with the same session restored the permitted views without a new provider request. Scripted tests separately verified a public conclusion, publication IDs and a model-only note.

The optional `--live openai-codex/gpt-6-luna openai-codex/gpt-6-sol` mode uses configured accounts and consumes provider quota. Both real models replied `Hello, operator!` to a synthetic greeting in Main. The live test covers the greeting, not every scripted sequence below.

## Acceptance demonstration

1. Andrey asks a question in Main. A and B can each respond.
2. A opens a child with B. They exchange messages. One publishes a new conclusion in Main. The child transcript does not appear there.
3. Andrey inspects the child with a separate observation grant. Verify that observation alone cannot send to the child or start a model run.
4. Andrey creates a private discussion with B and a personal note. Verify that A receives neither. B receives no personal note. Test a model's single-member conversation too.
5. Switch between selected and combined views. Send to an explicit destination. Verify exactly one publication there and none elsewhere.
6. Pause, restart Pi, and reopen the views. Verify identities, permissions, history, pending work, and no duplicate execution. Resume explicitly.

Use scripted tests for exact sequences. A real model may choose silence. Report silence, failure, and lack of delivery separately.

## Not in this version

Remote participants, distributed storage, simultaneous model runs, ambient background initiation when no work is pending, native main-session participation, automatic summarization, and integration with existing watcher rules.
