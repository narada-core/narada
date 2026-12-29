# Main request comparison

For the same session snapshot, input text, order, execution boundaries and provider responses, a change of sender must not change the number, order or JSON bodies of Main provider requests. Compare subsequent requests, not just the submitted message. Local commands are controls, not model input. Never run participant text through the local command dispatcher.

Run from `packages/agent-pi-extensions` on Windows:

```sh
node test/participant-routing-conpty.mjs "$PI_CLI" ../../node_modules/.pnpm --equivalence
node test/participant-routing-conpty.mjs "$PI_CLI" ../../node_modules/.pnpm --participants
```

The `cycle`, `review-cycle` and `origin-cycle` cases test an explicit source-dependent selection. Direct input is eligible for `/repeat-cycle 1 1 --yes`. A side publication is not. For the publication run, the expected replay message is the operator message from request 1. The test checks the entire request, including the same substitution in later history. All other Main messages must match.

For local mock runs only, set `PI_PAIR_EVIDENCE` to a private directory outside the repository to save the complete requests. Each pair prints a unique directory with `typed.json` and `publication.json`. Each file contains the case name and all actual Main and side requests in arrival order, including any rejected request. These files can contain local paths and conversation text. Delete them when the investigation ends.

Set `PI_PAIR_CASES` to a comma-separated list to select cases. Set `PI_PAIR_SEED` to reproduce a generated sequence. The mock provider records complete parsed bodies and replays responses except for the origin action described below. It rejects a changed or extra request before sending a response. After the session drains, the test checks for missing requests. It compares Main and side calls separately. See `participant-equivalence.test.mjs` for negative controls.

- `origin-*` uses the same real draft and identical provider responses. After the draft is ready and all work stops, the operator types the text without touching the draft, or approves it through the menu. The input hook must report one `interactive` or one `extension` submission, respectively, before Main request 2. The fixture records the source outside the session. It does not add the source to the request. These cases cover idle, replay, restart, compaction and tool continuation. They test approved publication, not automatic publication.
- `review-*` uses the real publication menu and the original Pi API. Both runs start with the same pending proposal. In the reference run the operator discards it and types the text. In the comparison run the operator approves it. Only the latter publishes. Neither run changes the publication policy between submissions. This tests whether the decision has effects beyond the user input.
- Cases without the `origin-` or `review-` prefix use automatic publication. In the reference run the first participant returns `silent` and the operator types the text. In the other run the first participant returns `publish` with that text. This is the only change to the response tape. It is necessary to supply the same input without creating a publication in the reference run. Both runs use the unmodified Pi API. The comparison includes the first participant request and all later participant requests.
- `parallel-identical` starts two provider calls. While Main processes the first input, the second participant submits the same text. Main must receive two user messages, not one. `parallel-denial` changes B to deny after both calls start and before either response returns. B must not submit its proposal.
- `repeat` holds the first iteration after the participant returns and before Pi drains deferred submissions. The reference run submits terminal text at that point, not while the provider is still running. Both runs release the same wait. The fixture does not replace the submission API.
- `generated` and `review-generated` include duplicate text, an invalid participant action and restart. The unit suite also generates sequences with pause, resume, cancellation, direct addresses and failures.
- `review-mixed-during-compact` queues the tested text before another terminal message. `review-earlier-during-compact` reverses the order. Compare both. Pi holds editor messages outside AgentSession and drains them at compaction end. The extension wraps the editor submit callback. It puts submitted text and publications into one FIFO while compaction is active. It never reads a key press to infer whether the operator submitted text.

## Reproduce compaction and editor behavior

- `review-threshold-during-compact` reports 120000 input tokens on Main request 2. `review-overflow-during-compact` returns HTTP 400 with `context_length_exceeded` instead. The fixture waits for Pi to identify the compaction reason and holds the summary response. It submits an earlier line, the tested input and a later line. Check all three positions, the summary and the original question on retry. These are reviewed comparisons, not identical-origin tests.
- `review-duplicate-during-compact` checks two copies with a distinct intervening message. `review-cancel-during-compact` aborts the summary, not the accepted input. `review-dequeue-during-compact` restores a native follow-up to the editor and clears it. That follow-up must not reach Main.
- Set `PI_PAIR_EDITOR=recent-first` or `PI_PAIR_EDITOR=recent-last` to load the recent slash command extension before or after the participant extension. Run `PI_PAIR_CASES=template,review-mixed-during-compact`. Without this variable the fixture uses the standard editor. Unit tests use a custom editor accessor and check the original callback, recall rules and local controls.

**Order failure on unpatched releases:** Set `PI_PAIR_CASES=review-follow-during-compact`. Start manual compaction. While the summary is pending, submit the tested text. Then queue `queued follow-up` with the native follow-up action. Release the summary. The fixture binds F6 to follow-up and F7 to dequeue in its temporary profile. On Pi 1.10.0 and 1.11.0 the six Main requests match, but the later follow-up is at user index 1 and the earlier input at index 2 in both runs. The terminal calls `flushCompactionQueue` before the extension can release its held submissions. Pi needs a public ordered queue for both sources, including follow-up, cancellation and session ownership. Do not infer submission from key presses or execute participant text as a command.

**Receipt tests:** Apply both source patches in order. Only the side request comparison permits the verified author change. On a permitted post the expected side row changes from O to A, with the corresponding index removed from `newOperatorIndexes`. After restart, `earlierPublicAuthors` must identify A in the same position. A blocked recipient must not receive the row. Main never receives these fields. The strict Main comparison and the decision D controls remain separate.

**Local Pi patch:** Run `PI_PAIR_CASES=review-follow-during-compact,review-follow-first-during-compact,review-template-during-compact` against the [patched source builds](participant-pi-queue-request.md#manual-compaction-patch-for-the-two-source-tags). Check both directions. The submission and follow-up must occur at user indices 1 and 2 if the submission comes first, and 2 and 1 if the follow-up comes first. The template must reach Main as literal text. Use `review-duplicate-dequeue-during-compact` to check that withdrawal of an identical native follow-up does not remove the two earlier submissions.

## Reproduce the pending draft difference

```sh
PI_PAIR_CASES=origin-tool node test/participant-routing-conpty.mjs "$PI_CLI" ../../node_modules/.pnpm --equivalence
```

On Pi 1.10.0 and 1.11.0, requests 1 and 2 match. The mock Main response requests status, delivery, context, a change to publication mode and disconnect. In request 3, inspect `messages` for tool call IDs `command3` and `command4`, and inspect `tools`. With a pending draft, Pi blocks both changes. After approval, Pi changes the mode to deny and disconnects. The next request no longer includes `manage_participants`. Do not discard the reference draft, remove the protection or ignore these fields to make this comparison pass.

### Isolate the management action

Run the cases separately. The comparison stops before it responds to a changed request. Use `PI_PAIR_EVIDENCE` to inspect the two actual request sequences.

```sh
for name in origin-inspect-tool origin-publication-tool origin-disconnect-tool origin-tool tool review-tool; do
  PI_PAIR_CASES="$name" node test/participant-routing-conpty.mjs "$PI_CLI" ../../node_modules/.pnpm --equivalence
done
```

### Verify the authorized exception separately

```sh
PI_PAIR_CASES=origin-approved-publication-tool,origin-approved-disconnect-tool,origin-approved-combined-tool node test/participant-routing-conpty.mjs "$PI_CLI" ../../node_modules/.pnpm --equivalence
```

These three pairs do not count as identical sequences. The first two Main requests must match exactly. For requests 3 and 4, the fixture builds the expected body from a copy of the typed request. It checks the exact command IDs, arguments and pending-draft errors. Only the specified action results may change. Only disconnect may remove `manage_participants`. The fixture compares the complete expected body before replaying a response. It checks the draft, publication mode or disconnected state after the history request. Both senders must have three side requests unless approval caused disconnect. In that case only the initial side request may occur. Keep the strict cases above as negative controls.

Decision D permits delegated changes after approval without a second confirmation. It does not permit changes while a draft is pending. The `delegated draft effects` tests check the actions and confirmation count. Keep the request comparison strict: valid management actions can still produce different request bodies.

On both versions, `origin-inspect-tool` matched all four Main requests. It used status, delivery and context queries. After the last request, the fixture confirmed that only the typed run still had a pending draft. The following tests isolate the mutations. Array indices start at zero.

| Case | First difference in Main request 3 | Other difference |
| --- | --- | --- |
| `origin-publication-tool` | `messages[7].content`: review required versus `Publication Luna [A]: deny` | None |
| `origin-disconnect-tool` | `messages[7].content`: review required versus `Side participants disconnected.` | `tools` no longer lists `manage_participants` after disconnect. |
| `origin-tool` | `messages[10].content`: publication result | `messages[11].content` and `tools`: disconnect effects. |

Each mutation fails independently. The typed run made four Main requests. Replay stopped at request 3. There is no evidence for request 4 of the publication run. `tool` and `review-tool` each matched four requests, but neither kept a pending reference draft. They cannot establish equivalence for `origin-tool`.

## Reproduce the peer delivery failure

Run the terminal comparison with `PI_PAIR_CASES=origin-peer-denied`. A requires approval. B cannot publish. Delivery from A to B is denied. The first run leaves A’s draft pending and types the same text. The second run publishes A’s draft. The typed run requires `[0, 1, 1]` copies in B's three requests. The approved run requires `[0, 0, 0]`. All three Main requests must match. The fixture derives B's expected request from the typed reference: remove only the restricted row, retain Main reply 2 and check the resulting indexes. It compares the full body including later history. This verifies denial, not positive attribution. Without verified receipts the safeguard also withholds other extension input from B when any peer source is blocked or excluded.

Run `origin-idle`, `origin-compacted`, `origin-resumed`, `idle` and `branch` separately with `PI_PAIR_CASES`. The first failure stops a list. Both `origin-resumed` and `idle` fail if the next participant request omits the fact. Decision A permits a skipped call at the limit. It does not establish later recall. Keep the recall check separate from the recipient checks. The fixture checks both senders before it reports the loss. The trace counts exact occurrences of the submitted text in the provider messages. Zero requests after a branch means the participants disconnected. It does not establish retention or deletion at the provider.

### Separate isolation from missing recall

- `origin-reconnect-branch` navigates to the snapshot branch with a Main summary. It checks that management is off and the participants are disconnected. The operator reconnects the same model through the consent dialog. The new participant must receive one request with `check history` once. That request must not contain the old question, publication or branch summary. Check that the old draft is not available. This tests isolation after reconnect, not recall within an existing connection.
- `review-discard` uses a second, distinct proposal. The operator discards it in both runs. Check for no pending draft and a subsequent participant request. Search all Main and participant request bodies for the discarded text. The first proposal cannot serve as this marker because the reference run types it.
- `file revocation clears both HTTP histories before regrant` in `participant-session.test.mjs` uses Pi's built-in reader with synthetic files and a local HTTP provider. Run it with `node --import tsx --test --test-name-pattern='file revocation clears both' test/participant-session.test.mjs`. Both tests restore the read tool before the next turn. This prevents tool removal alone from explaining the loss of old file evidence. The tests check new requests, not provider storage.

## Conditions for the next request to match

1. Pi receives unlabelled user text. Local controls are not model input. The input handler uses the same address and scheduling rules for both sources.
2. The scheduler charges automatic calls before the provider returns. It uses neither the result nor pending publication text to select the next round. The terminal can display an author and status. Model-facing status omits the activity.
3. A routing action is not a peer message. The participant session replaces the terminal decision with a neutral completion in its active branch. This retains authorized evidence without passing the decision or its tool ID into the next request. Main and the side conversation receive the next eligible user input once.
4. Repeat dispatch uses async context identity through preflight. The input text check only excludes templates or injected text from side sharing. It cannot assign ownership to a repeat iteration.
5. Given the same next Main and side requests, recorded responses and external effects, these same rules apply on the next step. A difference in a subsequent body, order or count falsifies the claim.

## What the comparison does not require

The comparison requires the same model-visible effects. It does not require a specific scheduling policy. If each input always starts another automatic call and every call publishes, the chain cannot stop. The current implementation limits calls even after silence. It can therefore skip an unrelated question. At the limit, Pi now blocks a recognized direct address and notifies the operator. The `address` and `quiet-address` pairs check that the blocked input does not start Main or enter later Main history. A pass does not establish delivery. `direct-address` and `review-address` check delivery with a call available. Under decision A, the default recipient tests require no side call at the limit. They also require delivery on the next eligible input without a reset. If publication is denied, the call does not consume the automatic limit. Tests with a longer call limit check consecutive calls, not the default policy.

The test also does not require more file access. Existing grants require confirmation before participant posts can trigger reads. Equal requests alone cannot establish that a grant is appropriate.

## Default settings and consecutive calls

Use `setup()` for the default routing tests. `default recipients` tests each source after silence, publication, denial, failure, cancellation and pause with resume. It checks Main and the addressed participant separately. The unit fixture simulates Main starting a turn. The paired terminal cases check real Pi submissions. A unit source flag is not proof of a real submission.

The following tests need consecutive side calls to compare results across turns. `consecutive()` sets the limit before connection. The counts below are per cycle, not a request to reset the session. No test uses 99 to bypass the default. The settings range test still checks that 99 is valid.

| Rounds | Test subjects and reason |
| --- | --- |
| 2 | Compare cache policies, parallel cancellation with a subsequent cap, pause eligibility, restored roster eligibility, silent and failed status, prompt index origins, accounting failures, overlapping turn IDs and author exclusion before and after a change. |
| 3 | Compare retained, inherited and reset settings; consecutive sources; two direct addresses and a preflight; file access and cache changes; address recognition changes; scheduler order; rendered previews; Codex file isolation; shared tool results across reload; recovery after invalid replies; Codex payload diagnostics; and a failed call between two cache samples. |
| 4 | Check on-demand evidence on initial, subsequent, blocked and excluded calls. |
| 5 | Compare five instruction states and five history rows before reload. The busy submission test uses the menu for five inputs: first, second, busy, addressed and denied. It checks that the busy input creates new posts. |
| 6 | Run each of the six transport error categories in the same session. |

## Limits of the evidence

Pi handles local commands before the input hook. It has no public submission ID or unified compaction queue. The comparison covers the standard Pi editor, native text input and the tested extension set. It does not establish equivalence for extensions that replace the editor without composing the previous factory, arbitrary input transformations, all overflow retry paths or historical summaries. An unresolved difference in a Main request prevents acceptance.
