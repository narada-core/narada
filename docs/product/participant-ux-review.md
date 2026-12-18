# UX review: participants in Main

**Scope:** Pi terminal commands, participant replies in Main, and the commands that affect what participants see. This is a review, not a specification of shipped changes. The proposed screens and commands below do not exist yet.

**Evidence:** Operator exchanges with Astra and Luna, the extension source, the package README and existing test cases. No new usability study or live provider test was run for this review.

## Main finding

The operator asked “Luna, can you hear us?” to check the connection. That test requires a provider request and still cannot distinguish a connection problem from a decision not to reply. Later, Luna answered after Astra said she was disconnected. A statement about what `/reload` normally does was not evidence of the current connection state.

**Recommendation:** Give the operator a local way to answer three questions before sending another message: Who is connected? What will they receive? What happened to my last message?

## Findings in priority order

| Priority | Current behavior and consequence | Proposed change | Acceptance check |
|---|---|---|---|
| High | `A (openai-codex/gpt-6-luna): allow` describes a publication rule, not availability. A last run can belong to an earlier exchange or connection. | Show connection, publication and request state separately. Label saved outcomes as previous. Use “published”, not “heard” or “read”. | After reconnect, a saved post does not appear to answer a new question. Status works without contacting a provider. |
| High | `publication A deny` blocks posts, not provider requests. `pause` stops requests but records eligible messages for later. Tool previews can contain sensitive text. | Show the effect on recording, provider requests and posts before a change. Show effective sharing rules in the connection confirmation, including restored exclusions and whether tool previews are available. | An operator can tell whether the next tool preview can reach A without reading the README. |
| High | `/reload` and session navigation disconnect participants. Reconnecting with the same session and ordered model list can reuse stored text, including text from another branch. Management access resets. | Show a local reconnect action with the previous provider names, history scope and management state. Keep operator confirmation. Do not connect automatically. | Reload causes no provider request. After confirmation the operator can see what was restored and what reset. |
| High | `management on` gives P more than status access. P can resume requests, change sharing rules and disconnect. Turning management off does not reverse prior changes. | Show the grant scope and a persistent indicator. Report changes made by P with the actor, old value and new value. Consider a separate read-only option. | With management off, P cannot use the tool. When P cannot verify status, it says so instead of inferring it. |
| Medium | `/participants` opens a model picker when disconnected and prints status when connected. There is no argument completion. An already connected operator who enters `connect` gets generic usage text. | Make the bare command open one panel in both states. Keep direct commands. Add contextual completion, `help`, and a specific response for an existing connection. | A new operator can find Connect, inspect A, and find Disconnect without memorizing syntax. |
| Medium | `delivery deny T A` and `context A exclude T` have different argument orders and time scopes. Changing context can make omitted messages pending. | In the panel, select the participant first. Label controls “Future deliveries” and “Messages in model requests”. Show the number of affected pending messages before confirmation. Keep the existing command grammar. | An operator can block future tool rows and separately omit earlier tool rows. Neither action claims to erase stored text. |
| Medium | `review A` uses Yes to publish and No to discard. A change of publication mode also discards a pending draft. | Offer **Publish**, **Discard** and **Keep pending**. Esc keeps the draft. Warn before a mode change discards one. | Opening and closing a draft does not publish or lose it. |
| Medium | A participant gets its own nickname but not a complete map of speaker names. Luna answered a question addressed to Astra. A remembered objective can fall outside the message window. | Give each model the current speaker map. Distinguish an exclusive question from a standing monitoring task. Show whether an objective is saved or only in history. Do not infer a saved objective from a successful recall. | With P=Astra and A=Luna, A does not answer for Astra. A can still flag a specific quote under an explicit monitoring instruction. |

## Proposed panel

Use the same Pi editor and Main transcript. Reuse the selection pattern from `/turn-watcher`, not its review policy. The example below assumes a connected participant with default sharing and one completed exchange.

```text
Participants in Main                         Main model management: off
P  Astra   Primary assistant
A  Luna    Connected    Automatic posts      Last request: published
   openai-codex/gpt-6-luna
   Future deliveries: operator, primary assistant, rendered tool previews
   Model requests: up to 32 messages · no excluded authors

[Connect]  [Sharing]  [Publication]  [Pause]  [Disconnect]  [Help]
```

When disconnected, replace the participant controls with **Connect** and, if available, **Reconnect…**. Do not present an old model selection as an active connection. When paused, show **Recording locally. Resume can send pending messages.** Show **Review** only if a draft exists. Keep interrupted-run recovery separate from draft review.

For the editor footer, use one short line while connected, for example `A Luna · paused · 3 pending | P management on`. A pending count must come from the scheduler, not the number of transcript rows. Do not add a provider request to refresh the footer.

## Companion commands

| Command | Boundary to explain in the UI |
|---|---|
| `/reload`, `/resume`, `/tree` | Pi session operations are not participant controls. Show the resulting connection state. `/participants resume` resumes side requests, not a Pi session. |
| `/model` | Changes the primary model. Do not hard-code Astra as P or silently replace A or B. Refresh speaker labels. |
| `/compact`, `/after-compaction` | Pi compacts Main. This does not clear the participant database, change its context window or install instructions for A or B. |
| `/repeat`, `/repeat-then-notify`, `/repeat-cycle` | The extension shares matching interactive input, not extension-generated repeat iterations. `--compact-every N` affects Main only. Do not present a connected participant as a reviewer of every repeat iteration. |
| `/on-context-threshold` | A Pi context trigger is not a participant context rule. Show units: Pi context percentage versus participant message count. |
| `/turn-watcher` | A watcher evaluates turns under a rule. A participant can post in Main. Point users to the watcher when they need systematic review rather than conversation. |
| `/command-visibility` | Hiding a command removes a menu suggestion. It does not disable the command or revoke management access. |

## Operator task guide for the current version

| Goal | Command or procedure |
|---|---|
| Check connection without sending a prompt | `/participants status` |
| Connect Luna | `/participants connect openai-codex/gpt-6-luna` and confirm |
| Let P manage the connection | `/participants management on` · revoke with `/participants management off` |
| Inspect what A can receive | `/participants delivery show` and `/participants context A show` |
| Stop future tool delivery and omit earlier tool rows from A's requests | `/participants delivery deny T A`, then `/participants context A exclude T` |
| Hold A's replies for review | `/participants publication A approve`, then `/participants review A` |
| Stop new requests but keep recording | `/participants pause` |
| Stop recording and disconnect all sides | `/participants disconnect` · pending drafts are lost; saved history remains |

## Suggested delivery order

1. Fix status labels, sharing summaries, management feedback and command errors. Add argument completion. No new provider access or stored data is needed for these changes.
2. Add the panel, draft-safe actions and confirmed reconnect. Test with zero, one and two participants, a narrow terminal, a paused connection and a restored branch.
3. Review read-only management, saved objectives and speaker routing separately. Specify who can change each setting, what persists, and what goes to providers before implementation.

## Source references

Paths relative to `packages/agent-pi-extensions/`: `extensions/participants.ts` (commands, input filter, lifecycle, status and delegation), `communication/context.ts` and `communication/scheduler.ts` (request selection), `communication/publication.ts` (draft lifetime), `extensions/turn-watcher.ts`, `extensions/command-visibility.ts`, `extensions/repeat-turns.ts`, `extensions/after-compaction.ts`, `extensions/on-context-threshold.ts`, `test/native-participants.test.mjs`, `test/participant-routing-conpty.mjs` and `README.md`.
