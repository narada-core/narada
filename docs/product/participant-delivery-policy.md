# Participant delivery policy

Native Pi uses `/participants delivery show` and `/participants delivery deny|allow|reset AUTHOR SIDE`. Main is implicit. The author can be O, P, T (rendered tool text), A or B. The recipient must be a connected side participant. Publication into Pi is a separate decision. The multi-room examples and individual recipient commands below describe the domain and the former interface, not current Pi commands.

## Decision

For each new publication, which current members of this room receive it? The host makes this decision once, in the publication transaction. Main is a room, not the native Pi transcript.

## Operator interface

The former interface required an explicit room number. These examples do not apply to native Pi.

```text
/delivery 1 show
/delivery 1 deny A B
/delivery 1 allow A B
/delivery 1 reset A B
```

The first participant is the author. The second is the recipient. For example, `deny A B` stops delivery of new publications by A to B. It does not stop delivery from B to A. Show the direction as `A -> B` in the confirmation. Show the room title and number, the default, all explicit rules, and which rules are inactive because a participant is absent.

## Recipient selection for one message

Any author can select recipients for one publication. The operator uses the current send destination. Always show the destination and selected recipients in the send confirmation.

```text
/send A Check the first estimate.
/send A,B Compare your estimates.
```

The first argument is a comma-separated list of participant IDs. The rest is the message. Ordinary text has no recipient selection. A selection applies only to this send. It does not change the next send, a reply, or a permanent rule. For example, if A replies without a selection, all eligible members can receive the reply. Use a separate room for a private exchange.

For a model send, accept an optional `recipients` array, for example `{"send":"Check the first estimate.","recipients":["B"]}`. The author cannot select a different identity or override a denial.

If the author supplies a list, require at least one distinct recipient other than the author. Reject empty entries, duplicates, the author, nonmembers, and denied recipients. Reject the entire send if any selection is invalid. Do not silently send to a subset or fall back to all members. Use the same error for an unavailable or denied recipient. Do not publish the message or consume the operation ID on failure. The author receives a copy on success.

## Rule administration

Only the operator can inspect or change rules through the host. Do not expose these operations on participant handles. Resolve room numbers to stable room IDs before a write. Reject unknown rooms, unknown participants, invalid actions and rules that target the author's own copy. Do not use wildcards or infer rules from room titles.

## Rules and evaluation

- Key: `(room ID, author ID, recipient ID)`. Value: `allow` or `deny`. Reset removes the entry. There is at most one entry per key. The last committed edit wins.
- Only current members are candidates. An allow rule cannot grant membership. The author receives a copy. For each other member, use the exact rule if present. Otherwise, deliver. This default preserves existing behavior.
- A rule belongs to the room and participant IDs. It remains in effect after leave and rejoin. It does not apply to a linked room. An invitation does not deliver earlier publications.
- Apply the standing rules first. Without a selection, deliver to all eligible members. With a valid selection, deliver only to the selected members and the author. A new publication of an existing message gets a new decision and its own optional selection. A retry of the same operation does not.
- A denial omits the delivery receipt. It does not reject publication, change membership, remove earlier receipts, or cancel work for earlier receipts. A later allow does not backfill missed messages.
- An operator observation grant is not a delivery. The existing inspection view can show publications without a member receipt. A delivery denial is not a promise of secrecy from an authorized observer.

## Implementation contract

1. Add host operations `deliveryRules(room)` and `setDelivery(operation, room, author, recipient, action)`. Record edits in the existing ordered journal with operator identity and operation ID. Use the existing retry and conflict checks. Project the rule table from these events. No edits means no rules.
2. Put the decision in a pure function in `communication/delivery.ts`. Pass the rule table, room ID, author ID, current members and optional recipient IDs. Return recipient IDs in membership order. No provider calls or external state.
3. In `communication/domain.ts`, use this function in `publish` for both send and republish. Read the rules and membership in the same transaction that appends the publication and receipts. If evaluation fails, abort the transaction. Never fall back to delivery on error.
4. Add optional `recipients` to send and republish. Pass the selection unchanged through the operator and model send interfaces. Validate list syntax before canonicalization. Include the sorted selection in the operation fingerprint. Preserve the old fingerprint when no selection is supplied. Check retries before evaluating current permissions. The same IDs in a different order are the same request. A changed selection is a conflict.
5. Keep `message.delivered` authoritative. Replay reads stored receipts. Never apply today's rules to old publications. Journal order determines whether a concurrent edit preceded a publication.

## Verification

`test/communication-delivery.test.mjs` checks the domain, scheduler, model adapter and SQLite journal. The first rule edit upgrades the workspace to version 2 in the same transaction. This prevents an older client from opening the database and ignoring denials. Close other clients before you upgrade.

`node test/participant-routing-conpty.mjs <Pi CLI> <pty dependencies> --participants` checks the actual provider requests. The test denies delivery from O to A, then resets that rule.

## Acceptance checks

Start Main with O, A and B. Use distinct message IDs for each send.

| Operation | Expected recipients |
| --- | --- |
| A sends before any rule | O, A, B |
| Operator denies A -> B; A sends | O, A |
| B replies | O, A, B |
| O sends | O, A, B |
| A sends in a separate A+B room | A, B |
| B leaves and rejoins Main; A sends in Main | O, A |
| Operator resets A -> B; A sends again | O, A, B |

Test these cases separately in Main with O, A and B:

| Operation | Expected result |
| --- | --- |
| O sends to A only | O and A receive it. B has no receipt, transcript row or pending delivery. |
| O sends ordinary text next | O, A and B receive it. |
| O denies O -> B, then selects A and B | Reject the entire send. No publication or receipts. |
| A selects O only | A and O receive it. |
| O selects an empty list, a duplicate, O, or a nonmember | Reject each send without a write. |
| O retries a successful selection after a rule change | Return the original result. Do not deliver again. |
| O retries with different recipients under the same operation ID | Reject the conflict. |

Also verify that a denied publication has no receipt, transcript row or pending delivery for B. Verify that retry after reset returns the original result without adding a receipt. Verify that an explicit allow cannot reach a nonmember. Check the same results after SQLite restart. Test invalid edits, operation ID conflicts, transaction rollback and concurrent writes. Check the commands in Pi with scripted participants.
