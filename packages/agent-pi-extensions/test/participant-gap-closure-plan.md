# Participant gap closure plan

Status: Iteration 5 of 5 complete. Not accepted. See [verification results](#iteration-5-verification-results). This file does not authorize a change to permissions, publication policy or Pi.

## Objective

Change only the sender of a public text input. Main must send the same complete provider request bodies in the same order and quantity. Check the first request and all later requests, including tool calls, summaries, replay and restart. Start from the same session snapshot. Keep the input text, order, execution point, provider responses and external results the same.

Check conversation behavior separately. Two runs that both lose a message do not pass. Do not reset the exchange, force publication state to match, replace the submission API or remove fields from the comparison. Never execute participant text as a local command.

Baseline: 246 unit tests passed. On each of Pi 1.10.0 and 1.11.0, 33 paired scenarios compared 142 Main requests. Both production runs timed out under concurrent load and passed separately. These results describe the previous revision only. See [Main request comparison](participant-equivalence.md).

## Execution order

For each defect, save a failing example before changing production code. Record the initial state, input sequence, expected behavior and first difference. If the example passes, record what it covers. Do not claim a defect without evidence.

### 1. Establish reliable evidence (gaps 5 and 8)

- [ ] In `test/participant-routing-conpty.mjs`, reproduce the timeout at `fourth-native-input`. Record editor readiness, submission, input hook, provider arrival and terminal output. Keep diagnostic data out of provider requests. Check process, port and session isolation.
- [x] Replace any confirmed timing race with a wait for the required event. Do not resend a prompt or increase a timeout to obtain a pass. Run each version alone and both together under the original concurrent load. Require three consecutive passes in each configuration.
- [x] In `test/participant-equivalence.mjs` and `test/fixtures/participant-pair.ts`, identify the last common state before native submission. Test whether Pi can submit the same text through the real editor and a genuine participant path with identical provider responses and no other intervention. Record the exact event sequence in each run.
- [x] Keep the existing automatic and reviewed comparisons. Label them separately: automatic changes the first side response; reviewed changes the review decision. Neither alone isolates the sender. If Pi cannot isolate the sender, save a minimal example and identify the missing API. Keep gap 5 open.
- [x] Check that the comparison rejects changed history, tools, order, extra calls and missing calls. Reject a changed response in the identical-response test. Wait for all pending work before checking counts.

**Exit:** The harness detects deliberate differences. Each comparison states what changes. A blocked comparison cannot count as a pass.

#### Iteration 1 evidence

- Gap 5: **failed**. The new `origin-*` comparisons use the same provider responses. In the typed run the operator does not touch the draft. The other run publishes through the review menu. The fixture checks the actual input source before Main request 2. No publication state is reset. On each version, `origin-idle`, `origin-cycle`, `origin-resumed` and `origin-compacted` passed (3, 4, 3 and 5 Main requests respectively). `origin-tool` failed on both versions at Main request 3. See [the reproduction and fields](participant-equivalence.md#reproduce-the-pending-draft-difference). Keep this test in the default suite. The automatic comparison still changes a provider response.
- Required follow-up: reconcile delegated management with draft protection. Inspect `owner.hasDrafts()` and the publication mode change in `extensions/participants.ts`. Keep the existing test that forbids silent draft loss. Compare actual tool results, effects on the connection and later tool definitions. Do not hide the discrepancy with a success message. If a correction changes delegation rights, request a policy decision before implementing it.
- Gap 8: **open**. Both previous failures left `fourth-native-input` visible with six provider requests. The instrumented baseline did not reproduce the failure. The production probe now waits for the editor to display the text before it sends Enter separately. It checks one terminal event, one input hook and one agent start for that text. The trace includes the child process, session directory and provider port. No timeout increase or retry. Do not infer the original cause from a passing run.
- TypeScript and `node --test test/participant-equivalence.test.mjs` passed. The comparison now rejects a changed side response before replay. The mock serves recorded Main responses directly.

### 2. Restore default behavior tests (gap 6)

- [x] Audit each `series()` use in `test/native-participants.test.mjs`. Use default settings unless the test specifically needs multiple automatic rounds. Document each exception. Do not change a failing expectation to match the implementation.
- [x] Test silence followed by an unrelated question, a direct address and an explicit instruction for Main to stay silent. Repeat after publication, denial, failure, cancellation, pause and resume. Check the actual recipients and message counts.
- [x] Test identical concurrent inputs, two automatic speakers, a policy change during a call and a repeat iteration with an intervening message. Use real submissions for the paired tests. Keep generated unit tests as additional checks.

**Exit:** Each default behavior has an independent assertion. Preserve failing examples for steps 3 and 4.

#### Iteration 2 evidence

- Gap 8: The iteration 1 revision passed three consecutive production runs per version alone and three per version under concurrent load. Each load run also ran the unit suite and the original 33 paired cases per version. All 27 processes returned zero. The source checksums did not change during these runs. The original timeout did not recur. Its cause remains unconfirmed. This is not final verification of the iteration 2 revision.
- Gap 6: Audited 27 uses of `series()`. A trial with the override removed and expectations unchanged failed 30 of 129 native tests. Removed the 99-round helper. The [exception list](participant-equivalence.md#default-settings-and-consecutive-calls) records why 25 cases use 2–6 consecutive rounds. The busy submission test uses the menu. The unrelated-input cases now use defaults. The busy test also checks that the new posts exist before checking their delivery mode.
- Added 36 default checks: three input forms, six prior outcomes and two input sources. Six checks passed after denial. The other 30 failed. The side participant missed the next question. Main received both forms of direct address, including the explicit silence instruction. The fixture holds the first publication for the queued case. It does not reset the exchange. See `default recipients` in `test/native-participants.test.mjs`.
- Package result: 245 of 250 tests passed. The three default recipient tests and the failed and automatic variants of `unrelated inputs and addresses` failed. TypeScript passed. Keep the five failures visible until step 3. Review the existing `a silent side call reserves` test when deciding the policy. Its second input currently requires the opposite of the new delivery requirement.
- Real Pi submissions: `parallel`, `parallel-identical`, `parallel-denial` and `repeat` passed on both versions (15 Main requests per version). The last case checks that the intervening message reaches Main before iteration 2. These are automatic comparisons, not identical-response evidence. The iteration 1 `origin-tool` failure remains open.

### 3. Resolve scheduling and direct addresses (gaps 1 and 2)

Files: `extensions/participants.ts`, `extensions/repeat-turns.ts`, `communication/scheduler.ts`.

- [x] Trace the sequence from input through participant selection, provider call, publication and the next input. Identify which state can change a later Main request. Do not infer ownership from text equality.
- [ ] Test the limiting case: every eligible call publishes another eligible input. If every input must start a call and every proposal must publish automatically, the chain cannot stop. Identify which existing control can bound the chain without skipping unrelated questions. If none exists, present the conflict and obtain a policy decision before coding. Do not silently add a new approval rule.
- [x] Check explicit silence and the intended recipient before any fallback to Main. If delivery is blocked or ambiguous, notify the operator. Do not send that question to Main. Test with both senders, including at the limit. Distinguish the original question from a later authorized answer.
- [ ] Apply the selected rule to sequential, parallel, repeat and queued work. State the maximum automatic work from a finite set of inputs. Test the bound with participants that always publish. Check pause, cancellation, disconnect and restart.

**Exit:** The next unrelated question reaches eligible participants. A valid direct question reaches only its intended participant. Automatic chains stop within the stated bound. No sender-dependent Main difference occurs.

#### Iteration 3 evidence and decision required

- Trace: `input` checks repeat dispatch identity and `address` before Main starts. `before_agent_start` calls `nextRound` for a matching ordinary prompt. `finishExchange` sends the rendered exchange to `enqueue`. The scheduler selects eligible recipients from the live publications and delivery rules. `beginCall` charges an automatic call before the provider returns. `policy.propose` selects denial, review or publication. `publish` submits native user text with steering. A new input can arrive before that text starts a turn. `rounds`, `capacity` and `rest` affect later selection. Repeat uses the async dispatch identity in `repeat-turns.ts`, not the prompt text. A handled direct question skips Main. Its authorized answer is a separate input.
- Gap 1: `all calls publish` starts with one ordinary input and two eligible speakers. It drains every post, including posts added during the drain. Both sequential and parallel execution stopped after 2 posts at limit 1 and 6 posts at limit 3. These results cover fixed settings and serialized input starts, not arbitrary interleavings. For N speakers and L full rounds in this case, N × L posts use L − 1 continuation inputs and 1 + (N − 1) × L reserved inputs. There are no posts left. No general bound is claimed for queued, repeated or reconfigured work.
- Conflict: one speaker can always publish a new eligible question. If each question starts another call and every proposal must publish, each processed question replaces itself. The per-round run cap and sequential execution do not stop this chain. Counting calls stops it but also skips unrelated questions. Counting only actual posts still skips an unrelated input that arrives before a queued post. Identical text cannot identify the queued post. Approval and denial can stop a chain but change publication policy. The default tests `a silent side call reserves` and `default recipients` require different behavior after silence. Keep both visible until the decision.
- Decision required: may the extension continue delivery but hold proposals for review after a finite automatic publication budget? If so, specify the budget and which explicit operator action replenishes it. Otherwise specify which inputs may be skipped. No change to the call limit, automatic publication, approval or delegated authority in this iteration.
- Gap 2: before the fix, both input sources sent `Main, stay silent.` to Main. After `@A first`, both also sent `Main, stay silent. @A second` to Main. The input handler now blocks fallback and shows a notice. A recognized direct question at the limit consumes the same reserved input without starting Main. Tests cover missing, ambiguous, denied and paused targets, plus a later authorized answer. Delivery at the limit still fails. The two direct rows now show no Main input and no side request in the 20 failing combinations. The 10 unrelated failures still show Main only.
- TypeScript passed. Unit tests: 255 of 260 passed. The same five tests failed as in iteration 2. On each Pi version, six automatic pairs (`address`, `quiet-address`, `direct-address`, `continuation`, `parallel-identical`, `repeat`) compared 21 Main requests. One reviewed pair (`review-address`) compared 3. All seven passed. The first two verify blocking, not successful delivery. No `origin-*` case was rerun. Gap 5 remains open.

### 4. Preserve memory and peer delivery (gaps 3 and 4)

Files: `extensions/participant-sessions.ts`, `extensions/participants.ts`, `extensions/participant-files.ts`, `communication/scheduler.ts`.

- [x] Trace public conversation text, private text, routing decisions, tool evidence, usage and author labels separately. Identify which data reaches Main, peers, summaries and restored sessions.
- [x] Test a public fact that a participant must recall on a later turn. Inspect the actual outgoing context before and after compaction, branching and restart. Check that a neutral entry does not replace the only copy of the fact. Keep real usage accounting separate from context estimates.
- [ ] Test two peers with delivery allowed, blocked and later revoked. Require one copy per authorized recipient and no copy for a blocked recipient. Check sequential and parallel execution. Preserve attribution where authorized. Check whether a peer reply can expose the sender to Main. Escalate any conflict instead of deleting peer behavior.
- [ ] Verify that no private message, rejected draft or revoked file content enters a new public request. Test new and saved file grants, refusal and revocation. Do not widen permissions to obtain matching requests.

**Exit:** Show the retained facts and delivery counts in the requests. Check later Main requests, not only the transcript or terminal display.

#### Iteration 4 evidence

- Gap 3, partial correction: `routed public fact survives rollback` in `test/participant-session.test.mjs` uses a local HTTP provider. A public input contains `orchid-491`. A private turn, a failed public turn and two large public turns follow. Before the correction, manual compaction passed. Automatic compaction produced request 8 instead of stopping at 7. The router branched back past the saved summary after `prompt()` returned. `extensions/participant-sessions.ts` now replaces the routing decision at `agent_end`, after Pi saves the reply and before automatic compaction. It keeps the original reply for publication and usage. Both tests now show one fact in requests 4–7, including summary request 6. Request 7 uses the returned summary. No private text, failed input or unapproved proposal appears in those bodies. The meter records five outputs of 10 tokens and one separate summary output of 10. The context estimate excludes the routing output.
- Public flow: `publish` sends unlabelled user text to Main. `enqueue` sends the prompt as O, assistant replies as P and eligible tool previews as T. `communication/scheduler.ts` selects current authorized rows. Each participant has separate public and private in-memory sessions. Read results can persist in the authorized session. `routed read evidence` found tool result counts `[0,1,1,0]` across the initial request, continuation, follow-up and removal of the read capability. The new and saved grant, refusal, revocation and pending request tests passed. These tests do not establish that a participant cannot quote data it already received.
- Gap 3 remains open. On Pi 1.10.0 and 1.11.0 the later participant request contained one copy after `origin-idle` and `origin-compacted`, but zero after `origin-resumed`. Restart restores the connection, not the in-memory history. `idle` also had zero copies: the neutral entry replaced the proposal and the next input went only to Main. `branch` disconnected the participants, so no later participant request existed. Both senders gave these results. Do not import Main history or persist private data to restore recall.
- Gap 4 failed. In `peer delivery follows A to B permissions`, sequential and parallel execution both gave B one O row for each of deny, allow and deny again. Expected: no row, one A row, no row. [Real reproduction](participant-equivalence.md#reproduce-the-peer-delivery-failure): `origin-peer-denied` failed on each version. B's second request contained the denied post and request 3 retained it. All three Main bodies matched. B could not publish in this probe. A test of a reply that quotes an authorized sender still needs an attributed path. No permission or publication rule was changed.
- Decision required: how should Pi carry a verified sender through queued input for recipient checks? If B can see A's name or receives different text, B can identify A in a reply to Main. Requiring identical B requests for both senders conflicts with enforcing A's denial while permitting O. Do not infer authorship from text or remove the denial.
- TypeScript passed. Unit tests: 258 of 265 passed. Five routing failures and two peer failures remain. Per Pi version, `origin-idle`, `origin-compacted` and `origin-resumed` compared 11 Main requests; `idle` and `branch` compared 7. These five comparisons passed. The separate denied-peer case failed its delivery assertion. `origin-tool` remains open.

### 5. Verify compaction and editor behavior (gap 7)

- [x] Exercise manual compaction, automatic compaction and overflow retry. Submit text before, during and after each operation. Reverse the order of editor and participant inputs. Include duplicate text, steering, follow-ups and cancellation.
- [x] Test the standard editor, `recent-slash-commands.ts` and an existing custom editor. Check template text, local controls and literal participant text. Test session replacement and disconnect with pending work.
- [ ] Check that each accepted input arrives once in order. Check that cancelled input does not return and that no held input enters another session. Compare summary bodies, retained tools and subsequent requests.

**Exit:** Record results for both Pi versions. For each unsupported path, provide a minimal reproduction and identify the required Pi change. Do not claim coverage for that path.

#### Iteration 5 evidence

- Gap 7 failed. See [reproduction steps](participant-equivalence.md#reproduce-compaction-and-editor-behavior). In `review-follow-during-compact` Pi accepted the tested input first. A later native follow-up reached Main first. On Pi 1.10.0 and 1.11.0 the follow-up had user index 1 and the tested input had index 2. Both sender runs matched for all six Main requests. Equal bodies did not establish correct order. `InteractiveMode.flushCompactionQueue` can start the follow-up before the extension releases its held inputs. Pi needs a public queue that preserves order, submission mode, session ownership and cancellation for both sources. No change to Pi.
- `compaction editor composition`: with the recent command extension installed last, the original editor received two template submissions immediately instead of the local control alone. The recent extension had replaced the earlier `onSubmit` accessor. It now calls that setter and uses its returned handler. The custom editor test checks callback and history behavior, including the intentional `/snippet` recall exclusion. The synthetic participant text `/participants disconnect` remains literal. Both extension orders passed `template` and `review-mixed-during-compact` in real terminals on both versions (8 Main requests per order per version).
- On each version, `review-threshold-during-compact` and `review-overflow-during-compact` passed with 7 and 9 Main requests. The fixture held the summary after a threshold response or a context length error. The earlier line, tested text and later line reached Main in order. The restored summary and retry question were checked. `review-cancel-during-compact` cancelled the summary and kept the accepted text (4 requests). `review-dequeue-during-compact` restored and cleared a follow-up without resubmission (5 requests). Manual compaction in both orders and with duplicate text passed. The production probe retained the tool result across mid-turn compaction. These tests do not cover all combinations of tools, retry and cancellation.
- Unit checks cover disconnect, session shutdown and tree navigation with held participant work. These posts did not return after compaction failed. No claim is made for noncomposing editors or for cancelling individual extension-held messages through Pi's dequeue action.

## Iteration 5 verification results

**Not accepted.** TypeScript passed. The unit suite passed 265 of 272 tests both normally and under load. Five routing tests and two peer tests failed. The table counts each terminal scenario once per version. The default run stopped at the follow-up order assertion. Separate runs covered the remaining origin cases, including the denied-peer test after the tool failure. Request totals below count only passing pairs, once per pair.

| Pi version | Automatic passed / Main requests | Reviewed passed / Main requests | Identical-response passed / Main requests | Failed pairs |
| --- | --- | --- | --- | --- |
| 1.10.0 | 20 / 82 | 21 / 101 | 4 / 15 | 3 |
| 1.11.0 | 20 / 82 | 21 / 101 | 4 / 15 | 3 |

Each version passed 45 of 48 pairs. `review-follow-during-compact` and `origin-peer-denied` failed behavior checks after 6 and 3 matching Main requests respectively. `origin-tool` failed at Main request 3. The first changed tool result in `messages` is `command3` (publication); `command4` (disconnect) and `tools` also differ. No retry replaced any failure.

| Gap | Result | Evidence and remaining limitation |
| --- | --- | --- |
| 1 | Failed | `default recipients` and `unrelated inputs and addresses`: the limit skips questions. A publication policy decision is required. |
| 2 | Failed | `quiet-address` protects Main, but the intended participant still misses the question at the limit. |
| 3 | Failed | `routed public fact` passed. The `idle` and `origin-resumed` traces still show zero copies on the next side request. |
| 4 | Failed | `origin-peer-denied` and both `peer delivery follows` tests: denial does not block O rows. |
| 5 | Failed | `origin-tool`: pending draft protection changes actual tool results and tool availability. |
| 6 | Passed | Default recipient assertions now expose incorrect behavior. See the exception list in the comparison notes. |
| 7 | Failed | `review-follow-during-compact`: separate queues reverse the order. See iteration 5 evidence. |
| 8 | Blocked | `fourth-native-input` passed under load and separately. The original timeout did not recur. Its cause is unknown. |

The production probe passed separately for each version and with concurrent traffic. Repeated the original load configuration once on this revision: 17 automatic pairs (72 requests) and 16 reviewed pairs (70 requests) passed per version with both production probes and the unit suite running. The seven unit failures remained. The earlier three repetitions were on a different revision. Seeds: terminal 42; unit 11, 42 and 73. The 77 source, fixture and test checksums were unchanged. In Git Bash, `sha256sum extensions/*.ts communication/*.ts test/*.mjs test/fixtures/*.{ts,cjs} | sha256sum` gave `464df47c18a5fb1d6b9023a5608e117317252ff3341d919750bf9526ea778568`. Local logs: `/tmp/gap5b-*`, `/tmp/gap-gap5-load-*`, `/tmp/gap-gap5-seq-*`. Manifest: `/tmp/gap5-freeze`.

## Final verification

Update `README.md`, settings, consent text and [comparison notes](participant-equivalence.md) to match verified behavior. Freeze implementation, fixtures and tests. Record checksums, Pi versions and generated seeds. From `packages/agent-pi-extensions`, run:

```sh
../../node_modules/.bin/tsc --noEmit -p tsconfig.json
node --import tsx --test --test-concurrency=3 test/*.test.mjs
```

Set `PI_CLI` to the CLI for each version in turn. Clear `PI_PAIR_CASES` so the complete list runs. Run these commands separately for each version:

```sh
node test/participant-routing-conpty.mjs "$PI_CLI" ../../node_modules/.pnpm --equivalence
node test/participant-routing-conpty.mjs "$PI_CLI" ../../node_modules/.pnpm --participants
```

Repeat the concurrent load check from step 1. Confirm the checksums. If a file changes, start final verification again. Keep failures and retries in the report.

For each gap, record **passed**, **failed** or **blocked**, the test name, evidence location and remaining limitation. Report counts for each version and comparison type. For a mismatch, include the first request index and differing field. Do not accept the revision if a gap remains open, an expected behavior is missing or a request difference is unexplained. Finite tests do not establish universal equivalence.
