# Participant gap closure: execution plan after iteration 5

Status: The [final local checks](#current-comparison-results) passed on both isolated builds. [Public recall](#public-recall-after-a-summary-iteration-2-of-3) has a size limit. Do not release with this limitation unresolved. No release or activation.

[Previous results](participant-gap-closure-plan.md#iteration-5-verification-results) · [Reproduction steps](participant-equivalence.md)

## Acceptance rules

1. Change only the sender. Start from the same session snapshot. Keep text, order, execution points, provider responses and external results identical. Compare the complete JSON bodies, order and count of all Main requests. Include tools, summaries, replay and restart. Under decision D, accept only differences shown to result from an authorized management action after approval that the pending draft blocks. Record the differences. Do not call those requests identical or waive unexplained differences.
2. Check delivery, order, recall and permissions separately. Equal requests do not prove correct behavior. Keep the automatic, reviewed and identical-response results separate.
3. Do not reset an exchange, change draft state to match the other run, replace the submission API or omit comparison fields. Never execute participant text as a local command.
4. If two requirements conflict, save the smallest example and request a decision. Do not mark a blocked case as passed.

## 1. Preserve evidence first

Start here. No policy decision is necessary for these checks. Work from `packages/agent-pi-extensions` in `narada`.

- [x] Record the source checksums, Node and Pi versions, test seeds and commands. Use a separate temporary profile, port and session directory for each process.
- [x] Run the unit suite. Compare the failures with the previous result: five routing tests and two peer tests failed out of 272 tests. Keep the default settings and the gap 6 assertions.
- [x] On Pi 1.10.0 and 1.11.0, run each failing pair separately. Save both request sequences, the first difference and the observed effects. Keep diagnostics outside provider requests.

```sh
for name in origin-peer-denied origin-tool review-follow-during-compact; do
  PI_PAIR_CASES="$name" node test/participant-routing-conpty.mjs "$PI_CLI" ../../node_modules/.pnpm --equivalence
done
```

- [x] Add failing checks for missing recall after `origin-resumed` and `idle`. Distinguish zero copies from no later request. Add a test for a permitted peer reply that quotes the author. Keep these tests even if a decision is pending.
- [x] Start the gap 8 investigation in parallel. Trace editor readiness, Enter, the input hook, agent start and provider arrival for `fourth-native-input`. Do not resend input or increase the timeout.

### Iteration 1 results

Node 24.19.0. The initial source checksum matched the previous revision. The initial unit run reproduced all seven failures (265/272 passed). After the test changes, TypeScript passed and 265/273 unit tests passed. Unit seeds: 11, 42 and 73. No generated terminal case ran. No production code changed.

`permitted peer quotes the delivered author` used the author in B's incoming row to construct a reply. After operator approval, Main received `O said: violet-813` in both runs. The approved A post required `A said: violet-813`. This is a behavior test, not a comparison with fixed responses. It shows why decision C matters.

On each Pi version, three of eight selected pairs passed. The results were the same on both versions:

| Pair | Main requests | Behavior or first difference |
| --- | --- | --- |
| `origin-peer-denied` | 3 matched | B had `[0,1,1]` copies for both sources. The operator case passed. The denied post required `[0,0,0]`. |
| `origin-tool` | First 2 matched | Request 3 differed in `messages` at `command3`, then `command4`, and in `tools`. The typed run blocked publication changes and disconnect. The approved run allowed both. Replay stopped at 3 of 4. |
| `review-follow-during-compact` | 6 matched | The later follow-up had user index 1. The earlier input had index 2. |
| `idle`, `origin-resumed` | 3 matched per pair | Both runs made one later participant request with zero copies. The new checks require one copy. |
| `origin-idle`, `origin-compacted`, `branch` | 3, 5, 4 matched | The first two retained one copy. Branch navigation disconnected the participants. This does not verify recall after reconnection. |

Both production probes passed once under concurrent traffic. The traces show editor readiness, Enter, input, agent start and provider arrival in order. Ports 49389 and 49391 and the session directories were distinct. The timeout did not recur. Gap 8 remains open.

Local evidence: `/tmp/gap6-unit` (initial unit run) and `/tmp/gap6.4JzqeW/` (Git Bash). See `unit`, `quote`, `110-*` and `111-*` logs. Each pair log identifies its saved request directory. The 77-file manifest checksum after test changes was `a1005fc72d7daebdf3c6fd45679ac74ce8ba831b55958ccd7b4f73b44a166da0`. The manifest check passed. Use the commands in [final verification](participant-gap-closure-plan.md#final-verification) for the unit suite, TypeScript and production probes.

### Iteration 2 results

- Decision B: [Pi queue API request and reproduction](participant-pi-queue-request.md). The public interfaces in Pi 1.10.0 and 1.11.0 do not provide a common submission ID or access to the terminal compaction queue. `review-duplicate-dequeue-during-compact` retained the two accepted copies at user indices 1 and 3. Both runs reported `extension` twice. The native follow-up with the same text was withdrawn. A source label cannot establish authorship. The request is local. No external submission or change to Pi.
- Gap 7, partial correction: `identical editor and participant inputs after compaction: navigate before drain` reproduced two editor lines reaching the new branch in a simulated event sequence. Navigation kept the same session ID. `extensions/participants.ts` now cancels navigation and warns the operator while the extension holds input. After release, all three accepted lines stay on the original branch. A later navigation can proceed. Disconnect preserves editor input but drops the old publication. Session replacement clears both. This is unit evidence for the narrow timing window, not a terminal reproduction of that window.
- TypeScript passed. All 12 focused checks passed. The full suite passed 268 of 276 tests. The same eight failures remain. Per version, `branch`, `review-branch`, `review-duplicate-dequeue-during-compact` and `review-cancel-during-compact` passed (18 Main requests). The follow-up order and denied-peer tests still failed on both versions. Gaps 4 and 7 remain open.
- Local logs: `/tmp/gap7.bTXMjK/` in Git Bash. See `leak`, `focused`, `unit-final`, `final-*.log` and `after-*`. The final manifest checksum was `f4df69a0cbbcd6c17b34e8aaadf69d99acc449e536132fa0fe41b74684407450`. The manifest check passed.

### Iteration 3 results

- Gap 5 remains open. [Isolated management tests](participant-equivalence.md#isolate-the-management-action) show that changing publication mode and disconnecting each cause a mismatch without the other action. Read-only queries do not cause the mismatch. No production code or permissions changed.
- `owner.hasDrafts()` blocks delegated disconnect while **any** draft remains. The publication command blocks a mode change for the **affected participant** while that participant has a draft. Keeping a draft or refusing a destructive operator command preserves it. Publishing or discarding the last draft removes that protection. Tests check the next request, actual posts, management tool removal and availability of the original draft. One approval did not release a second pending draft from the same or another author.
- On Pi 1.10.0 and 1.11.0, `origin-inspect-tool`, `tool` and `review-tool` passed (12 Main requests per version). `origin-publication-tool`, `origin-disconnect-tool` and `origin-tool` each failed at Main request 3. Each typed run made four requests. Replay correctly stopped at the mismatch. Request 4 cannot be compared yet.
- Decision D: keeping current authority permits different results in the two states. One option is to require an operator decision for each delegated mode change and disconnect, independent of draft state. This would restrict existing authority. It would still need tests with identical operator decisions and retained draft protection. Do not implement this option without approval.
- TypeScript and 13 focused checks passed. Full unit suite: 279/287 passed. The same eight routing and attribution failures remain. Local Git Bash logs and saved request pairs: `/tmp/gap8.ZErLFY/`. The 77-file manifest check passed (checksum `0ae17b81e4214ec7931587946776cc47b43a6c2206aec66d26a2202b18143396`).

### Iteration 4 results

- [Isolation checks](participant-equivalence.md#separate-isolation-from-missing-recall): `origin-reconnect-branch` passed on both versions. After branch navigation, the operator reconnected the same model. Its first request contained the new question once. It did not contain the old question, publication or branch summary. No old draft was available. `review-discard` also passed. A second proposal, discarded through the menu, did not appear in any Main or participant request.
- Each version passed five of seven selected pairs: `origin-idle`, `origin-compacted`, `branch`, `origin-reconnect-branch` and `review-discard` (19 Main requests). `idle` and `origin-resumed` each matched three Main requests but failed recall. The next participant request contained zero copies for both senders. The first failure follows a skipped delivery. Restart restores settings without the old in-memory history. Decision E remains open.
- Both production probes passed, including private message isolation. Two local HTTP tests used new and retained file grants. Each recorded 12 requests. Before revocation, each channel retained its own file evidence. After revocation, refusal and a new grant, neither channel sent the old evidence. Revocation also stopped a pending continuation. The replacement public history survived cleanup. The retained-grant test supplies the retained actor to the file service; separate unit tests check settings restoration. This does not establish deletion at a provider.
- TypeScript passed. Unit suite: 281/289 passed. The same eight failures remain. No production code, access rules or retention settings changed. Git Bash logs: `/tmp/gap9.enSoOJ/`. The first `new-*` launches used the same path for the log and evidence directory and stopped before the pairs ran. The corrected runs used `pairs-*.log` and distinct evidence directories. Counted each pair once. The manifest check passed (checksum `28bb91a77a5c1f43ef60e8f192030a5ee69e539e785a67873f297104cbd883c0`).

### Iteration 5 results

**Do not release.** Each Pi version passed 47 of 54 pairs. In 51 pairs, both senders produced identical complete Main request sequences. Four of those pairs failed a separate behavior check. In three other pairs, request 3 differed. Replay stopped at that request. The README, connection consent and execution settings now warn that a public post can bypass a block on its author. No permission changed.

| Pi | Comparison | Passed pairs | Identical sequences | Main requests: typed / posted | Matching requests before first difference or end |
| --- | --- | ---: | ---: | ---: | ---: |
| 1.10.0 | Automatic | 19/20 | 20 | 82 / 82 | 82 |
| 1.10.0 | Reviewed | 23/24 | 24 | 116 / 116 | 116 |
| 1.10.0 | Identical responses (`origin-*`) | 5/10 | 7 | 38 / 35 | 32 |
| 1.11.0 | Automatic | 19/20 | 20 | 82 / 82 | 82 |
| 1.11.0 | Reviewed | 23/24 | 24 | 116 / 116 | 116 |
| 1.11.0 | Identical responses (`origin-*`) | 5/10 | 7 | 38 / 35 | 32 |

The results below apply to both versions. `V` is `110` or `111`. Only gap 5 had a first differing Main request. Message indices start at zero.

| Gap | Status | Test, requirement and observation | Log or next decision |
| --- | --- | --- | --- |
| 1 | Failed | `default recipients: Unrelated question` required Main and A once each. Only Main received it. `failed` and `automatic` omitted `another question`. `all calls publish` stopped at the tested limits. This is not a general bound. | `load1-unit`, A |
| 2 | Failed | `default recipients: @A respond` and `Main, stay silent. @A respond` required A alone. Neither A nor Main received the question at the limit. | `load1-unit`, A |
| 3 | Failed | `idle` and `origin-resumed` required one copy. Each sender had one later participant request with zero copies. Rollback, manual and automatic compaction, and isolation after reconnection passed. | `full-V-0`, `full-V-2`, E and gaps 1, 4 |
| 4 | Failed | `origin-peer-denied` required `[0,0,0]` for A. B received `[0,1,1]`, correct only for O. Both execution modes failed the permission test. The approved quote identified O instead of A. | `full-V-6`, `load1-unit`, B and C |
| 5 | Failed | `origin-publication-tool` and `origin-disconnect-tool` first differed at request 3, `messages[7].content`. `origin-tool` first differed at `messages[10].content` on request 3. The typed run kept the draft and blocked changes. Approval allowed changes. Disconnect also changed `tools`. Each replay received 3 of 4 requests. Read-only inspection passed. | `full-V-3` through `full-V-5`, D |
| 6 | Passed | The default recipient tests used the default round limit. They exposed the failures in gaps 1 and 2. The [exceptions](participant-equivalence.md#default-settings-and-consecutive-calls) use explicit limits for consecutive calls. | `load1-unit`, `test/native-participants.test.mjs` |
| 7 | Failed | `review-follow-during-compact` required submission before follow-up. User indices were 2 and 1 respectively. All six requests matched. Both recent editor registration orders passed `template` and `review-mixed-during-compact` (3 and 5 requests per order). | `full-V-1`, `V-recent-first`, `V-recent-last`, B |
| 8 | Blocked | `fourth-native-input` reached the provider in all 12 production runs. Each version passed three times alone and three under load. No timeout recurred. The original cause is unknown. Decide whether these results suffice for closure. | `solo1-V-prod` through `solo3-V-prod`, `load1-V-prod` through `load3-V-prod` |

**Evidence.** Git Bash directory `/tmp/fixed.9H90ry/`. Node 24.19.0. `run.sh` records the commands. `manifest` covers 77 files. SHA-256: `5d3cf93eb7678a970c61d8954dff70b887eda036980665e53ebf3bf717293810`. Checks passed after each load and at the end. `all`, `auto`, `review` and `*.cases` record the case lists. `audit.log` identifies the request directories under `evidence/full-V/`. `audit.cjs` compared the saved bodies in arrival order. Terminal seed 42. Unit seeds 11, 42 and 73. The editor checks and load repetitions do not add to the table.

TypeScript returned 0. All three unit runs returned 1 with the same eight failures (281/289 passed). Each load started both production probes, the unit suite and the original automatic and reviewed lists for each version together. Per version and load, 17 automatic pairs matched 72 requests. Only `idle` failed behavior. All 16 reviewed pairs passed (70 requests). Production and reviewed processes returned 0. Automatic lists returned 1 at `idle`, then 0 for the remaining cases. Both default suites started without case or editor overrides. After each failure, the next process ran the remaining list. All seven segments per version ended at a failure (exit 1). No case was missing. All four extra editor processes returned 0. See `*.status` for individual exit codes.

## 2. Operator decisions after verification

The operator supplied A–F after iteration 5. The results above describe the tested revision before these decisions. Keep the original comparisons and report any differences.

| ID | Decision and implementation scope | Affected checks |
| --- | --- | --- |
| A | No. Stop participant delivery at the automatic limit. Do not introduce held proposals. Keep the direct-address safeguard: notify the operator and do not send a blocked direct question to Main. | Gaps 1, 2: `default recipients`, pending response cases, `all calls publish`. Distinguish exhausted limits from eligible turns. |
| B | Yes. The operator authorizes changes to Pi for verified sender and submission IDs and a common ordered queue with cancellation and session ownership. Verify the implementation against both target versions. | Gaps 4, 7: `origin-peer-denied`, `review-follow-during-compact`, withdrawal and navigation tests. |
| C | The operator delegated the simplest solution. Apply the existing permission to the verified author. Exclude denied posts. For permitted posts, keep the actual author, including in authorized replies. Do not add a second copy. | Gap 4: sequential and parallel peer delivery, `origin-peer-denied`, permitted peer quote. |
| D | The operator approved publication changes and disconnect after approval without extra confirmation. Keep delegation checks and protect pending drafts. The operator also approved the narrow exception in acceptance rule 1. Verify the action and its effects separately from strict equality. | Gap 5: `origin-publication-tool`, `origin-disconnect-tool`, `origin-tool`. |
| E | The operator approved local storage of authorized public facts per participant and session. Confirm consent at connection. Retain only memory from the selected branch until deletion or revocation. Delete affected memory immediately on revocation. Provide an explicit command to clear memory. Never persist private messages or rejected drafts. Do not import Main history. | Gap 3: `origin-resumed`, `origin-reconnect-branch`, file revocation and isolation tests. |
| F | Yes. **Gap 8 closed by operator decision.** The operator accepts the 12 production passes. The cause of the original timeout remains unknown. | `fourth-native-input`: three runs alone and three under load on each version. |

### First execution after decisions A–F

- A: The existing scheduler already stops delivery at the limit. Updated `test/native-participants.test.mjs` to check the reserved input and the next eligible input in the same session. The checks require a notice for a blocked direct question, no fallback to Main and no lost eligible call. A denied publication mode does not consume an automatic round. No scheduler change was necessary. This resolves the five earlier routing expectations, not the general bound for arbitrary interleavings.
- D: Added a check for no additional confirmation in all nine delegated draft cases. All passed. The three strict management comparisons still differ at request 3. Do not report them as equivalent.
- B and C: Retrieved the two tagged Pi source snapshots and located the [submission and queue boundaries](participant-pi-queue-request.md#source-locations-for-decision-b). The Pi changes are not implemented. Both versions still deliver the denied post to B and reverse follow-up order. Do not enable a new delivery path before verified receipts are available.
- E: No storage change. The next participant request still contains zero copies in `idle` and `origin-resumed`. F: the operator closed gap 8 on the previous production evidence.
- Evidence: `/tmp/decisions.fG3Z5g/` (Git Bash). TypeScript passed. `final`: 22/22 focused tests passed. `unit`: 286/289 passed. Only the two peer permission cases and the author quote failed. The first focused run counted a direct-question display entry as a publication. The final check counts only user submissions. The manifest check passed (`2dc3f173d66bb3f52f55813e5838ebd1f8176b58a76338ec38750c47d0cb0a9d`).
- Each version passed six of 13 selected terminal pairs: `address`, `quiet-address`, `direct-address`, `review-address`, `cycle` and `origin-inspect-tool` (20 Main requests). The seven failures were the same as in iteration 5. See `110-*` and `111-*` for logs and exit codes. This was a focused check, not a new release verification.

### Execution after approval of the D exception and E controls

- Gap 5 passed under the [approved exception](participant-equivalence.md#verify-the-authorized-exception-separately). Pi 1.10.0 and 1.11.0 each passed the three `origin-approved-*` cases. Each case compared all four Main requests. Requests 1 and 2 matched. Requests 3 and 4 differed only in the approved action results and, for disconnect, removal of the management tool. The typed draft remained pending. Only disconnect stopped subsequent participant calls. The three original strict controls on each version still stopped at request 3. Do not count the exception cases as identical sequences.
- E, partial: `/participants clear-memory A` clears the selected participant's current public and private sessions after operator confirmation. The command rejects delegated use, invalid IDs and pending drafts. It checks again after confirmation. It does not remove Main history, public logs or provider records. No new persistence is active. Do not save unverified peer input as authorized public memory. Finish B and C before enabling restart retention.
- TypeScript passed. Unit tests: 289/292 passed. Two peer permission tests and the authorized author quote still fail. Local logs: `/tmp/approved.8QGuHS/`, `unit`, `clear`, `110-*`, `111-*`. Raw requests: `final110/`, `final111/`. The first publication probe expected the wrong status label. The final check uses the actual mode in the status row. Manifest SHA-256 `80c37519a56d6a023385288ee6bfe297576c3d580db33668e14e1dc19dbc5087` verified. This is not a full release check.

### Decision C: protect restricted recipients on existing Pi versions

- Reproduced the leak in sequential and parallel execution. The test applies the restriction after input but before delivery. Before the correction, B received the restricted row as O. The extension now checks peer delivery blocks and context exclusions when it selects recipients and before a participant call. A restricted recipient does not receive the unverified input. Direct questions also use this check. Main can still quote public text.
- `origin-peer-denied` passed on Pi 1.10.0 and 1.11.0. B received `[0,1,1]` copies from interactive input and `[0,0,0]` from publication. The three Main requests matched. The fixture checks the entire expected peer body, including the retained Main reply and changed indexes. `review-peer` and `parallel-denial` also passed (nine Main requests per version across all three pairs).
- Gap 4 remains open. Without a verified receipt the safeguard can withhold permitted extension input, including editor input released after compaction. The allow case still reports O instead of A. Do not infer an author or enable persistent peer memory on that basis. The next step is the Pi submission and queue work in decision B.
- TypeScript and both production probes passed. Unit tests: 292/295 passed. The two peer permission tests now pass the deny and revoke checks but fail on the permitted author. The approved quote also identifies O instead of A. Git Bash evidence: `/tmp/peer.yab5Po/` (`before`, `after`, `final`, `110`, `111`, `raw110/`, `raw111/`, `prod110`, `prod111`). Manifest SHA-256 `61064e71db5b6e39d6d203e84cf811c5538cb0171cf87f9fa7d451de9de9f39d` verified.

### Gap 3: recall after a Main-only turn

- Both sender tests failed before the correction. A completed Main-only turn now keeps permitted public input in memory for each eligible participant. The next public request includes it as history, not as a new question. No extra participant call starts. A reset invalidates pending history. Cancellation and blocked direct questions add nothing. This change does not write history to disk.
- Pi 1.10.0 and 1.11.0 passed `idle`, `origin-idle` and `origin-peer-denied` (nine matched Main requests per version). Each idle run had one later request with one copy. `origin-resumed` still failed on each version: one later request, zero copies for both senders. Restart retention remains blocked on verified authorship and consent.
- TypeScript passed. Six focused tests passed. Unit tests: 295/298 passed. The same three attribution tests failed. The manifest check passed. Evidence: `/tmp/recall.5shxP1/` (`before`, `after`, `unit`, `110`, `111`, `raw110/`, `raw111/`, `manifest`).

### Decision B: local buffer, not Pi delivery confirmation

- Added `communication/submissions.ts` and `test/submissions.test.mjs`. The local buffer separates submitting ports, preserves acceptance order and mode, and invalidates withdrawn or replaced receipts. An overflow retry keeps the original receipts. A rejected handoff does not block the next input. Narada uses the buffer for literal submissions held during compaction. It does not infer the sender from Pi events.
- TypeScript and 16 focused tests passed. Unit tests: 301/304 passed. The three peer attribution failures remain. On Pi 1.10.0 and 1.11.0, `review-duplicate-dequeue-during-compact`, `review-cancel-during-compact` and `review-overflow-during-compact` passed (19 matched Main requests per version). `review-follow-during-compact` failed on both versions. Pi's native follow-up still overtook the extension submission. The local buffer does not control that queue.
- Gaps 4 and 7 remain open. The Pi source snapshots and installed releases have not changed. See [remaining Pi work](participant-pi-queue-request.md#local-queue-and-remaining-pi-work). Manifest check passed. Evidence: `/tmp/receipts.RCFihi/` (`focus-final`, `unit`, `110`, `111`, `raw110/`, `raw111/`, `manifest`).

### Decision B: manual compaction order in isolated Pi builds

- Applied [the local patch](../patches/pi-manual-compaction.patch) to the two tagged source copies. No installed file changed. The patch uses the existing `sendUserMessage` API. It queues literal submissions and native follow-ups in acceptance order. Narada invalidates the guard after disconnect, branch change or shutdown. Cancelling the summary leaves the guard valid. This is not proof of sender identity.
- Before the patch, `review-follow-during-compact` reported submission 2 and follow-up 1 on both versions. Both patched versions reported 1 and 2. The reverse case reported 2 and 1. The first prototype waited for the complete run, which increased duplicate-dequeue requests from six to seven. The final patch waits for preflight. It retained the six requests and user indices 1 and 3. Template text remained literal.
- Nine comparisons passed per version (52 complete Main requests each): `review-{follow,follow-first,duplicate-dequeue,template,cancel,earlier,mixed,overflow,threshold}-during-compact`. The last two check the existing automatic fallback. Both production probes passed. TypeScript passed for Narada and both Pi source copies. Twelve focused guard and handoff tests passed. Unit tests: 305/308 passed. Three peer attribution tests still fail.
- Git Bash evidence: `/tmp/piorder.YBMtId/` (`first10`, `first11`, `next10`, `next11`, `nextraw10/`, `nextraw11/`, `guards`, `build10`, `build11`, `prod10`, `prod11`, `unitfinal`, `manifest`). The first transpile lacked relative import rewriting. The type checks needed the declared development types. The final runs used isolated CLI copies with both changed runtime modules compiled from the tags. Manifest check passed. Patch SHA-256 `ea04fcedc248874d9900afd0be33dc58c9159fb3c811121a826701213fc51a99`.
- The manual order reproduction now passes. Do not close B or release: Pi still needs verified, session-bound submission receipts through consumption, withdrawal and retry. The automatic fallback is not a common native queue. Gaps 3 and 4 remain open.

### Decisions A, B, C and E: receipt and memory revision

The earlier results are historical. Use both patches in [the Pi source instructions](participant-pi-queue-request.md#manual-compaction-patch-for-the-two-source-tags). The patch order is `pi-manual-compaction.patch`, then `pi-submission-receipts.patch`. Neither installed release has changed. The isolated source builds for 1.10.0 and 1.11.0 passed TypeScript. A second application of both patches with zero fuzz produced the same sources.

- **B.** Pi gives the submitter a new object before asynchronous work. The submitter cannot select an ID. Pi checks the session and single use. It passes the receipt through input, prompt start and message consumption without adding it to message content. A steering or follow-up entry has its own message object. Dequeue never puts extension text into the command editor. The submitter can observe consumption, withdrawal, handling, rejection or session replacement. The terminal queues literal text during manual, threshold and overflow compaction. Unpatched Pi still needs the local fallback.
- **C.** A private weak map in `extensions/participants.ts` binds each post to its author and connection. The scheduler includes the native author copy only in the live exchange. It does not publish another message. Delivery and context rules apply to the actual author. `newOperatorIndexes` no longer lists an A post. The side comparison checks that author change both in the new row and in recalled history. No projection applies to Main. The first repeat comparison failed at side request 2: the history correctly contained A but the test still required O. The corrected repeat comparison passed on each version.
- **E.** The connection confirmation covers local plaintext storage. Existing connections without consent do not enable it. `extensions/participant-memory.ts` retains authorized public input and the selected leaf ID, not the Main transcript. The file name separates sessions, rosters and participant identities. Restore checks the selected branch and permissions before the next public request. File and delivery revocation, context exclusion and confirmed deletion remove the affected store. Shutdown does not revoke consent. Private questions, drafts, unverified extension text, provider responses and tool output do not enter this file. The public workspace journal and Main transcript are separate from this memory.
- **A.** `bounds/first` reproduced an extra round: A's post used the reserved turn before B started. B's post then caused four calls instead of two. Additional speakers now charge the round in which they started. A queued exchange checks the limit again at delivery. The two-speaker case now gives A, B exactly once. The sequential and parallel tests also reject a third preflight admitted before round two finishes.
- **Call bound with fixed permissions.** Let N count independent inputs, L the automatic round limit and M the maximum number of automatic speakers per exchange. At most N × L rounds can start automatic calls and at most N × L × M such calls or posts can result. Each completed L-round cycle with X extra speakers reserves 1 + X Main-only inputs. Before another automatic round can start, the cycle must therefore consume L + 1 + X inputs and can supply at most L + X. Each complete cycle uses at least one independent input. The last cycle can stop without paying the remaining reserve. Count approvals and explicit repeats separately. Do not use this bound across budget resets without accounting for work already in flight. The separate counter model exercised 27 small configurations (`bound.log`); it is not a proof for arbitrary changes to permissions.
- **Production control.** `finalprobe11` received eight requests instead of ten in the three-round file test. A verified post had lost the operator-granted `read` tool. Restored the grant check for new permitted native inputs independently of the author label. The test now requires A, no operator index, exactly the original tools and all ten requests. `finalprobe10` timed out waiting for the reload notification. Both complete production probes then passed (`probeA10`, `probeA11`). The seven focused scheduler tests and all 317 unit tests passed.
- **Separate SDK shutdown check.** `sdk10` and `sdk11` verified receipt uniqueness, withdrawal of identical inputs, replay rejection and consumption against local HTTP. `lifecycle.mjs` exposed an extra HTTP request on disposal of a busy SDK session. On both unmodified and patched versions, `disposal.mjs` recorded two identical bodies within each run for the initial input, no copy of the withdrawn follow-up. Calling `abort()` and awaiting it before disposal gave one request. This is not the terminal shutdown sequence. Do not claim exact-once HTTP on abrupt SDK disposal. The unmodified and patched SDK runs use different documentation paths; they are not identical-origin comparisons.
- **Evidence.** Git Bash `/tmp/piorder.YBMtId/`. Keep `frozen/` and `final/` as superseded runs. Their manifests intentionally no longer match. Only `closure/` uses the revised scheduler and production checks. `verify.sh` runs the complete default list including the three approved actions, retains the strict negative controls, and continues after a failure. Seed 42. Manifest SHA-256 `2c48129cf64b48b9d7dbbd8d1588dc7fc35ebe43c007afed9e0c19ebbab14491`. No activation or release.

### Permission changes: iteration 1 of 3

The `closure/` results below apply to the previous revision. Do not use them for release. The new verification directory is `/tmp/piorder.YBMtId/policy1/`.

`policy-before` shows four failures. A grant during a denied or reviewed call allowed a post without a charge. Also, disabling all automatic speakers erased unpaid turns. `extensions/participants.ts` now charges a newly permitted reply before native submission. It keeps earlier charges when permission changes. The four tests now pass. The status test also checks the reserved turn before review. An initially automatic call still pays once, even after revocation, failure or cancellation.

**Bound for finite inputs and resets.** Count scheduler calls, not HTTP attempts. Let L be the largest round limit and M the largest scheduler run limit per exchange during the trace. Use the run limit, not the roster size: delivery rules can change while a speaker answers. Set K = L × M. Count N independent input events, including explicit repeat iterations, manual approvals and any outstanding inputs at the start. Count R budget resets (repeat, connection replacement or restart). A reset that discards unfinished work can increase the bound. Assume one native consumption per automatic post, no replay and no other automatic source of inputs. Count other sources in N.

A paid cycle with q charged rounds and x additional charged speakers consumes at least q + x + 1 different inputs: q for calls and x + 1 for reserved turns. It can supply at most q + x posts. Each such cycle therefore uses at least one net input. An unpaid cycle has at most K charges, uses at least one input if it has any charge, and can add at most K − 1 net inputs. There are at most R + 1 unpaid cycles, including the final one. Thus at most N + (R + 1) × (K − 1) paid cycles and R + 1 unpaid cycles can occur. A conservative bound on charged calls, and separately on automatic posts, is K × (N + (R + 1) × K). Without resets only the final cycle can be unpaid; it cannot supply a previous cycle. The tighter bound is N × K. Permission changes do not reset the counters. No finite bound in N alone is claimed for unlimited administrative resets. Format retries and file reads are not new scheduler calls.

### Public recall after a summary: iteration 2 of 3

`policy1/` is superseded. Both first-load production probes stopped in the menu before any model request. The next probes passed. Changes to the tested source invalidated the manifest. Do not use that run for release.

`summary-before` shows that a model summary omitted `orchid-512` in both manual and automatic compaction. With storage consent, Narada now associates verified public input and its author with the accepted participant session entry. For each later public request, it uses the selected branch and the most recent compaction boundary to find removed entries. It supplies the original input in a separate history row. It does not write this row back to Pi. It does not infer authors from summary text. A session reset removes this index. Private messages, drafts, tool output and unverified extension submissions cannot populate the index.

`summary-run10` and `summary-run11`: all 21 participant session tests passed on each isolated Pi build. Two consecutive requests after each incomplete summary contained the two removed facts and the recent fact once each. Revocation removed them. `summary-all`: 325/325 tests passed. TypeScript passed. The first isolated test launch lacked the package module declaration. The rerun used the package's `package.json`.

The added JSON history row has a size limit in bytes equal to one quarter of the model context window in tokens. This is a conservative size rule, not a token count. If the row exceeds this limit, Narada warns the operator and uses the summary and recent messages. A summary can also independently quote an input. Do not claim unlimited recall, semantic accuracy or removal of duplicate quotations from model output. The new verification directory is `/tmp/piorder.YBMtId/summary2/`.

### Current comparison results

**SDK disposal: iteration 3 of 3.** Use `/tmp/piorder.YBMtId/shutdown/closure/` for both isolated builds. All earlier evidence directories are historical. The `summary2` run stopped at the checksum change for the receipt patch. The new manifest SHA-256 is `a4b8feebe983a3f649a09d4cb0b2a1357c826faaf1dfb8dcc5fc1e6b4124fe84`. Seed 42. Both patches applied in order with zero fuzz. The resulting sources matched both TypeScript builds.

`shutdown/before10` and `before11` show a second initial HTTP request when a steering or follow-up message was queued. Aborting the transport did not stop the post-run loop. The revised receipt patch marks the session as disposed and stops the loop before transport cancellation. It clears the queue and rejects new submissions. `test/participant-sdk-disposal.mjs` passed all five cases per build (`after10`, `after11`): zero HTTP requests during preflight disposal, one during each active disposal. The queued text did not reach HTTP. `run10` and `run11` also passed the receipt lifecycle checks. This fix covers SDK disposal, not transport retries after an independent network failure.

`shutdown/variable-limits.mjs` checked 54 small configurations with variable grants, earlier cycle termination and up to one reset. No case exceeded the [bound](#permission-changes-iteration-1-of-3). The abstract check supplements the scheduler regression tests. Both final builds passed 21 participant session checks each (`recall10`, `recall11`). In the file names, `10` means Pi 1.10.0 and `11` means Pi 1.11.0. The results were the same for each version. `all` lists 59 pairs. `full-<version>-0` starts with default settings. The next three files continue from the next case after each expected rejection. All 59 cases ran once on each version.

| Check | Result per Pi version |
| --- | --- |
| Complete Main equality | 53 pairs, 234 requests. All fields, order and count matched. |
| D: approved effects | 3 pairs, 12 requests. Expected differences verified. Not identical. |
| D: strict controls | All 3 rejected request 3. `origin-publication-tool`: changed publication result. `origin-disconnect-tool`: changed disconnect result and management tool list. `origin-tool`: changed both results and tool list. Pending drafts still blocked these actions in the typed run. |
| A: limits and recipients | Sequential, parallel, delayed speaker, queued preflight and direct question checks passed. The iteration 1 bound allows permission changes and counts resets separately. |
| B: compaction and queues | Earlier submission and follow-up at 1, 2; reverse at 2, 1. Duplicate dequeue kept indices 1 and 3. Manual cancellation, literal template, threshold and overflow checks passed. `shutdown/recent-first*` and `shutdown/recent-last*` each passed seven additional pairs (41 requests) per version. |
| C: author and permission | `origin-peer-denied` gave B `[0,1,1]` for typed input and `[0,0,0]` for A's post. Permitted peer and author quote tests passed. Receipt fields were absent from the recorded HTTP bodies. |
| E: recall | `origin-resumed` gave one later request with one copy for each sender. Branch reconnection excluded the old input. The privacy, file revocation, deletion, context, rejected draft and selected-branch tests passed. This does not establish lossless recall after arbitrary model-generated summaries. |
| Load | Each of three runs passed 17 automatic and 16 reviewed pairs (142 requests) per version. Both production probes and all 325 unit tests passed in each run. The complete pair suite ran concurrently. |

The final runner exited with status 0. All 101 checksums matched after verification. Each version passed three production probes under load and three consecutive probes alone (12/12 total, eight checks per probe). Narada TypeScript passed. The strict controls intentionally return nonzero status. Do not add them to the identical pairs. See `report.mjs`, `closure/evidence/`, `closure/*.cases`, `closure/*.status` and `closure/manifest`. Keep the busy SDK disposal finding separate from the terminal probes. Do not release with unresolved gaps.

### Original decision questions (historical)

| ID | Decision required | Work that must wait |
| --- | --- | --- |
| A | May delivery continue when the automatic publication budget is exhausted? If yes, specify the budget, how to hold proposals and which explicit operator action restores the budget. Otherwise identify which inputs may be skipped. | Gaps 1 and 2. One always-publishing speaker can otherwise cause an infinite chain. |
| B | Can Pi supply a verified sender and submission ID through its public API, with ordered enqueue, cancellation and session ownership? Identify the supported releases and who can change Pi. | Gaps 4 and 7. Do not identify a sender from text, timing or a key press. |
| C | When O may send to B but A may not, which peer requests and replies must match? Can an authorized peer identify A in a reply? | Gap 4. Preserve denial. Report any resulting Main difference under the original acceptance rules. |
| D | Which management actions may Main perform when a draft exists or has just been approved? Must the operator confirm a mode change or disconnect in both cases? | Gap 5. Preserve pending drafts and existing authority until approval. |
| E | Which authorized public facts may survive restart? Specify storage, consent, expiry, revocation, deletion and branch boundaries. | Gap 3. Do not persist private data or import Main history. |

## 3. Execute the corrections

Save a failing example before each change. Run the focused unit tests and both terminal versions after each change. Stop the affected work if a permission check fails. Keep unrelated work separate.

### 3.1 Protect peer delivery first — gap 4, decisions B and C

- [ ] Trace a verified submission from `extensions/participants.ts` to `communication/scheduler.ts`. Keep routing metadata out of Main. Check permission at delivery, including after a queued policy change. Never treat an unverified participant post as operator text.
- [ ] Test deny, allow and revoke in sequential and parallel modes. Include identical text from two senders. For new posts, require zero, one and zero authorized copies respectively. Check attribution, later context, summaries and replies to Main.
- [x] Recheck private messages, rejected drafts, file grants, refusal and revocation. `origin-peer-denied` must show `[0, 0, 0]` for the denied post in B's requests. Check the permitted operator input separately.

### 3.2 Preserve submission order — gap 7, decision B

- [x] Reproduce the two queues in `review-follow-during-compact`. The earlier submission had user index 2 and the later follow-up had index 1. Verify the public Pi API before changing the editor integration. If it cannot preserve order, submit the reproduction and API requirements to the Pi maintainer. Keep this gap blocked.
- [x] Test both orders, duplicates, steering, follow-ups, manual compaction, threshold compaction and overflow retry. Run with the standard editor, the custom editor and both registration orders of `recent-slash-commands.ts`.
- [ ] Require one delivery per accepted input in the correct order. Cancelling a summary must not cancel accepted input. A withdrawn input must not return. Test disconnect, tree change and session replacement. Check history, templates and local controls.

### 3.3 Bound automatic work — gaps 1 and 2, decision A

- [x] Verify decision A against the current automatic call limit. Resolve the conflicting silence tests against the recorded decision.
- [ ] State the maximum number of automatic calls and publications for a finite input set. Test always-publishing speakers, simultaneous calls, queued inputs, repeat, pause, cancellation, restart and disconnect. Check that an automatic post cannot replenish its own budget.
- [x] Verify all default recipient cases after silence, publication, denial, failure, cancellation and pause/resume. At the limit, send an ordinary question only to Main. Block a direct question and notify the operator. Require delivery to eligible recipients on the next available turn.

### 3.4 Preserve draft protection — gap 5, decision D

- [x] Check `owner.hasDrafts()` and management actions in `extensions/participants.ts`. Test mode changes and disconnect with a pending draft, after approval and after refusal. Compare real effects, not only status text.
- [x] Keep the strict `origin-tool` comparison. Verify the decision D exception separately for publication changes and disconnect, alone and together. Check request 3, especially `command3`, `command4` and `tools`, and all later requests. Do not discard the typed draft or simulate success. Fail on any unexplained difference.

### 3.5 Restore authorized recall — gap 3, decision E and steps 3.1 and 3.3

- [x] Trace each permitted public fact through `extensions/participant-sessions.ts` and `extensions/participants.ts`. Separate missing delivery from loss during compaction or restart. Check access again before restoration.
- [ ] Require one copy of the test fact in the next eligible request after idle, rollback, manual and automatic compaction, and restart. Check branch isolation after reconnection. Exclude private, rejected and unauthorized material. Verify usage totals separately from context estimates.

### 3.6 Verify reliability — gap 8

- [x] The timeout did not recur. The original cause is unknown. The operator accepted the 12 production passes under decision F.

## 4. Verify one fixed revision

- [x] Update the README, consent text, settings and comparison notes to describe verified behavior. Freeze source, fixtures and tests. Follow the [verification commands](participant-gap-closure-plan.md#final-verification). Clear `PI_PAIR_CASES` and `PI_PAIR_EDITOR` for the default runs.
- [x] Run TypeScript, all unit tests and both complete terminal suites on each version. If a suite stops, run the remaining cases separately. Keep the original failure. Do not count retries as new cases.
- [x] Require three consecutive production passes per version alone and three under concurrent load. For each load run, start both production probes, the unit suite and the original 17 automatic and 16 reviewed pairs per version together. Record seeds, case lists, exit codes and log paths. Confirm the checksums. Restart verification if a tested file changes.
- [x] Report each gap as passed, failed or blocked. Include the test name, expected and actual results, first differing request and field, evidence path and remaining limitation. Report pair counts and Main request counts by version and comparison type.

**Release rule:** Do not accept the revision while a gap is open, an expected behavior is untested or a request difference remains unexplained. A change to the acceptance rules requires a separate recorded decision.
