import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { reviewInSession, type ReviewerLink } from "./watcher-session.js";
import { loadWatcherTui, pickWatcher, type PickerState } from "./watcher-picker.js";
import { changeWatchers, checkpoints, claimReview, defaultWatcherId, generation, isWatcherActive, loadWatchers, maxActiveWatchers, maxWatchers, outcomes, recordOutcome, rules, watcherName, type Outcome, type Reviewer, type Rule, type Watcher } from "./watcher-registry.js";
import { judgePush, observePush, parseDecision, relevant, rulePrompt, type Decision, type PushEvidence } from "./watcher-rules.js";

export { parseDecision } from "./watcher-rules.js";
const entryType = "narada:turn-watcher-v1";
const pushNote = "No verified push result matched the claim.";
const openNote = "The reply reports an unanswered item.";
type DecisionRecord = { rule: string; watcherId: string; watcherName: string; turnId: string; decision: Decision };
type Manager = ExtensionContext["sessionManager"];
type Entry = NonNullable<ReturnType<Manager["getEntry"]>>;
type Model = NonNullable<ExtensionContext["model"]>;
type Origin = { sessionId: string; base: string | null; prompt: string };
type Turn = { id: string; reply: string; evidence: PushEvidence };
type Job = { ctx: ExtensionContext; session: string; turn: string; controller: AbortController };
// This package compiles against older Pi declarations. complete is a Pi 1.8 API.
type Complete = (model: Model, context: {
	systemPrompt: string; messages: { role: "user"; content: string; timestamp: number }[];
}, options: { maxTokens: number; cacheRetention: "none"; signal: AbortSignal }) => Promise<{
	stopReason: string; content: { type: string; text?: string }[];
}>;

async function pickReviewer(ctx: ExtensionContext): Promise<Reviewer | undefined> {
	const models = ctx.modelRegistry.getAvailable();
	const providers = [...new Set(models.map(model => model.provider))].sort();
	if (!providers.length) { ctx.ui.notify("No reviewer models with configured authentication are available.", "warning"); return undefined; }
	const provider = await ctx.ui.select("Turn watcher: provider", providers);
	if (!provider || !providers.includes(provider)) return undefined;
	const ids = [...new Set(models.filter(model => model.provider === provider).map(model => model.id))].sort();
	const model = await ctx.ui.select(`Turn watcher: model (${provider})`, ids);
	return model && ids.includes(model) ? { provider, model } : undefined;
}

function clean(text: string) { return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "); }

function captureTurn(manager: Manager, origin: Origin): Turn | undefined {
	if (origin.sessionId !== manager.getSessionId()) return undefined;
	const entries: Entry[] = [];
	let id = manager.getLeafId();
	while (id && id !== origin.base && entries.length < 400) {
		const entry: Entry | undefined = manager.getEntry(id);
		if (!entry) return undefined;
		entries.push(entry);
		id = entry.parentId;
	}
	if (id !== origin.base) return undefined;
	let user = false;
	let reply: { id: string; text: string } | undefined;
	const calls = new Map<string, { name: string; arguments: unknown }>();
	const evidence: PushEvidence = { receipts: [], unverified: false };
	for (const entry of entries.reverse()) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") {
			const text = typeof message.content === "string" ? message.content : message.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n");
			// Fail closed on merged follow-ups, or a prompt that no longer matches the run origin.
			if (user || text !== origin.prompt) return undefined;
			user = true;
		}
		if (!user) continue;
		if (message.role === "assistant") {
			for (const item of message.content) if (item.type === "toolCall") calls.set(item.id, item);
			// Keep line boundaries for local rule matching, not terminal rendering.
			reply = message.stopReason === "stop" ? { id: entry.id,
				text: message.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n").slice(-4000).split("\n").map(clean).join("\n"),
			} : undefined;
		}
		if (message.role === "toolResult") {
			const call = calls.get(message.toolCallId);
			if (call && call.name === message.toolName) observePush(evidence, call, message);
		}
	}
	return reply?.text.trim() ? { id: reply.id, reply: reply.text, evidence } : undefined;
}

function previousReview(path: string, manager: Manager, reviewer: Reviewer, watcher: Watcher, revision: number): ReviewerLink | undefined {
	const session = manager.getSessionId();
	const reviews = checkpoints(path, session, watcher.id);
	for (let id = manager.getLeafId(); id;) {
		const entry: Entry | undefined = manager.getEntry(id);
		if (!entry) break;
		id = entry.parentId;
		const saved = reviews.get(entry.id);
		if (saved?.link && saved.generation === revision && saved.route?.provider === reviewer.provider && saved.route.model === reviewer.model) return saved.link;
		// Old embedded checkpoints may contain full prompts; do not import them.
	}
	return undefined;
}

function latestMessage(manager: Manager): string | undefined {
	for (let id = manager.getLeafId(); id;) {
		const entry: Entry | undefined = manager.getEntry(id);
		if (!entry) break;
		if (entry.type === "message" || entry.type === "custom_message" || entry.type === "compaction") return entry.id;
		id = entry.parentId;
	}
	return undefined;
}

export default function registerTurnWatcher(pi: ExtensionAPI, path = join(getAgentDir(), "turn-watcher.json"), runSession = reviewInSession) {
	const jobs = new Map<string, Job>();
	let origin: Origin | undefined;
	let warned = false;
	function warn(ctx: ExtensionContext) { if (!warned) ctx.ui.notify("Turn watchers: cannot access turn-watchers.sqlite.", "warning"); warned = true; }
	function cancel(id: string, reason: string) {
		const job = jobs.get(id);
		if (!job) return;
		jobs.delete(id);
		job.controller.abort();
		try { recordOutcome(path, job.session, id, job.turn, { state: "cancelled", reason }); } catch { warn(job.ctx); }
	}
	function forgetSession() { origin = undefined; for (const id of jobs.keys()) cancel(id, "Session changed or closed"); }
	pi.on("session_start", forgetSession);
	pi.on("session_shutdown", forgetSession);
	pi.on("session_tree", forgetSession);
	pi.on("before_agent_start", (event, ctx) => {
		origin = ctx.hasUI && ctx.mode === "tui" && "messageType" in event && event.messageType === "user" && typeof event.prompt === "string"
			? { sessionId: ctx.sessionManager.getSessionId(), base: ctx.sessionManager.getLeafId(), prompt: event.prompt } : undefined;
	});

	pi.registerCommand("turn-watcher", {
		description: "List and manage watchers for the current session",
		handler: async (args, ctx) => {
			if (!ctx.hasUI || ctx.mode !== "tui") return;
			const session = ctx.sessionManager.getSessionId();
			const state: PickerState = { query: args.trim().slice(0, 256), row: 0 };
			let helpers;
			try { helpers = await loadWatcherTui(); }
			catch { ctx.ui.notify("Turn watchers: cannot load the picker.", "warning"); return; }
			while (ctx.sessionManager.getSessionId() === session) {
				let choice;
				try { choice = await pickWatcher(ctx, loadWatchers(path), session, state, helpers, outcomes(path, session)); }
				catch { warn(ctx); return; }
				if (!choice) return;
				try {
					if (choice.action === "add") {
						const label = await ctx.ui.select("Rule for the new watcher", Object.values(rules));
						const rule = (Object.keys(rules) as Rule[]).find(key => rules[key] === label);
						if (!rule) continue;
						const name = await ctx.ui.input("Name for the new watcher", rules[rule]);
						if (name === undefined) continue;
						const reviewer = await pickReviewer(ctx);
						if (!reviewer || ctx.sessionManager.getSessionId() !== session) continue;
						const row: Watcher = { id: randomUUID(), name: watcherName(name), rule, reviewer, mode: "one-off", sessions: {} };
						changeWatchers(path, rows => {
							if (rows.length >= maxWatchers) throw new Error(`The list can contain up to ${maxWatchers} watchers.`);
							return [...rows, row];
						});
						state.id = row.id;
						continue;
					}
					const row = choice.watcher;
					let update: (current: Watcher) => Watcher | undefined;
					if (choice.action === "remove") {
						if (!await ctx.ui.confirm("Remove watcher?", `Remove ${row.name} from all sessions? Its transcripts will not be deleted.`)) continue;
						update = () => undefined;
					} else if (choice.action === "rename") {
						const name = await ctx.ui.input("Rename watcher", row.name);
						if (name === undefined) continue;
						update = current => ({ ...current, name: watcherName(name) });
					} else if (choice.action === "toggle") {
						const enable = !isWatcherActive(row, session);
						const reviewer = row.reviewer ?? (enable ? await pickReviewer(ctx) : undefined);
						if (enable && (!reviewer || !await ctx.ui.confirm(`Activate ${row.name} for this session?`, `Matching replies will be sent to ${reviewer.provider}/${reviewer.model}. Parallel sessions also send their own retained review context.`))) continue;
						update = current => {
							if (isWatcherActive(current, session) === enable || current.reviewer?.model !== row.reviewer?.model || current.reviewer?.provider !== row.reviewer?.provider || current.mode !== row.mode) throw new Error("The watcher changed. Select it again.");
							return { ...current, reviewer, sessions: { ...current.sessions, [session]: enable } };
						};
					} else {
						const modelOption = "Choose provider and model", modeOption = "Choose review mode", resetOption = "Reset parallel session link";
						const setting = await ctx.ui.select(row.name, [modelOption, modeOption, resetOption]);
						if (setting === resetOption) {
							if (await ctx.ui.confirm(resetOption, "The next review starts a fresh reviewer session. Existing transcripts are kept.") && ctx.sessionManager.getSessionId() === session) {
								cancel(row.id, "Reviewer link reset");
								generation(path, session, row.id, true);
								ctx.ui.notify("Reviewer link reset for this session.", "info");
							}
							continue;
						}
						if (setting === modelOption) {
							const reviewer = await pickReviewer(ctx);
							if (!reviewer) continue;
							const wasActive = Object.values(row.sessions).some(Boolean);
							if (wasActive && !await ctx.ui.confirm("Change reviewer for active sessions?", `Matching replies will be sent to ${reviewer.provider}/${reviewer.model}.`)) continue;
							update = current => {
								if (!wasActive && Object.values(current.sessions).some(Boolean)) throw new Error("The watcher became active. Select it again to approve the new destination.");
								return { ...current, reviewer };
							};
						} else if (setting === modeOption) {
							const oneOff = "One-off (current turn only)", parallel = "Parallel session (separate Pi transcript)";
							const picked = await ctx.ui.select("Turn watcher: review mode", [oneOff, parallel]);
							if (picked !== oneOff && picked !== parallel) continue;
							const mode = picked === parallel ? "parallel" : "one-off";
							if (mode === "parallel" && row.mode !== mode && !await ctx.ui.confirm("Enable a separate reviewer session?", "Pi will save matching replies in a separate reviewer transcript. The reviewer can use its own prior messages and summaries.")) continue;
							update = current => ({ ...current, mode });
						} else continue;
					}
					if (ctx.sessionManager.getSessionId() !== session) return;
					changeWatchers(path, rows => {
						if (!rows.some(item => item.id === row.id)) throw new Error("The watcher was removed in another window.");
						const next = rows.flatMap(item => item.id === row.id ? update(item) ?? [] : [item]);
						if (choice.action === "toggle" && next.filter(item => isWatcherActive(item, session)).length > maxActiveWatchers) throw new Error(`A session can have up to ${maxActiveWatchers} active watchers.`);
						return next;
					});
					if (choice.action !== "rename") cancel(row.id, "Watcher settings changed");
				} catch (error) { ctx.ui.notify(`Turn watchers: ${error instanceof Error ? error.message : "Cannot save changes."}`, "warning"); }
			}
		},
	});

	pi.registerEntryRenderer<DecisionRecord>(entryType, (entry, _opts, theme) => {
		if ((entry.data?.rule !== "push-evidence-v1" && entry.data?.rule !== "open-issue-v1") || entry.data.decision?.kind !== "flag") return undefined;
		const name = typeof entry.data.watcherName === "string" ? clean(entry.data.watcherName.slice(0, 80)) : "Push evidence";
		const text = `Watcher · ${name}: ${entry.data.rule === "open-issue-v1" ? openNote : pushNote}`;
		return { invalidate() {}, render(width) { return width > 0 ? (text.match(new RegExp(`.{1,${width}}`, "gu")) ?? []).map(line => theme.fg("muted", line)) : []; } };
	});

	function schedule(ctx: ExtensionContext, watcher: Watcher, session: string, turn: Turn) {
		if (!relevant(watcher.rule, turn.reply)) return;
		const record = (outcome: Outcome) => recordOutcome(path, session, watcher.id, turn.id, outcome);
		if (jobs.has(watcher.id)) { claimReview(path, session, watcher.id, turn.id, { state: "skipped", reason: "Previous review still running" }); return; }
		const reviewer = watcher.reviewer;
		const registry = ctx.modelRegistry as typeof ctx.modelRegistry & { complete?: Complete };
		const complete = registry.complete?.bind(registry);
		const model = reviewer && registry.find(reviewer.provider, reviewer.model);
		if (!reviewer || !model || !registry.hasConfiguredAuth(model) || (!complete && watcher.mode === "one-off")) {
			claimReview(path, session, watcher.id, turn.id, { state: "unknown", reason: "Reviewer or credentials unavailable" }); return;
		}
		const revision = watcher.mode === "parallel" ? generation(path, session, watcher.id) : 0;
		if (!claimReview(path, session, watcher.id, turn.id, { state: "pending" })) return;
		const controller = new AbortController();
		const job: Job = { ctx, session, turn: turn.id, controller };
		jobs.set(watcher.id, job);
		const timeout = AbortSignal.timeout(watcher.mode === "parallel" ? 60_000 : 10_000);
		const signal = AbortSignal.any([controller.signal, timeout]);
		const prompt = JSON.stringify({ reply: turn.reply });
		const systemPrompt = rulePrompt(watcher.rule);
		let link: ReviewerLink | undefined;
		const run = async (): Promise<Decision> => {
			try {
				let text: string;
				if (watcher.mode === "parallel") {
					const result = await runSession({ storage: join(dirname(path), "turn-watcher-sessions"), cwd: ctx.sessionManager.getCwd(), parentSessionId: session,
						watcherId: watcher.id === defaultWatcherId ? undefined : watcher.id, model, previous: previousReview(path, ctx.sessionManager, reviewer, watcher, revision), systemPrompt, prompt, signal });
					signal.throwIfAborted();
					link = result.link;
					text = result.text;
				} else if (complete) {
					const result = await complete(model, { systemPrompt, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] }, { maxTokens: 320, cacheRetention: "none", signal });
					signal.throwIfAborted();
					if (result.stopReason !== "stop") return { kind: "unknown", reason: "Reviewer did not finish" };
					text = result.content.flatMap(c => c.type === "text" ? [c.text] : []).join("");
				} else return { kind: "unknown", reason: "Reviewer unavailable" };
				const decision = parseDecision(text, turn.reply);
				return watcher.rule === "push-evidence" ? judgePush(decision, turn.evidence) : decision;
			} catch (error) {
				return { kind: "unknown", reason: timeout.aborted ? "Review timed out" : error instanceof Error && error.name === "ReviewerLinkError" ? "Reviewer transcript unavailable; reset its link" : "Reviewer request failed" };
			}
		};
		// Release the job on a timeout even if the provider does not honor abort.
		const onTimeout = () => {
			if (jobs.get(watcher.id) !== job) return;
			jobs.delete(watcher.id);
			try { record({ state: "unknown", reason: "Review timed out" }); } catch { warn(ctx); }
		};
		timeout.addEventListener("abort", onTimeout, { once: true });
		void run().then(decision => {
			if (jobs.get(watcher.id) !== job || signal.aborted) return;
			const current = loadWatchers(path).find(row => row.id === watcher.id);
			if (!current || !isWatcherActive(current, session) || current.mode !== watcher.mode || current.rule !== watcher.rule ||
				current.reviewer?.provider !== reviewer.provider || current.reviewer.model !== reviewer.model ||
				(watcher.mode === "parallel" && generation(path, session, watcher.id) !== revision)) { record({ state: "cancelled", reason: "Watcher settings changed" }); return; }
			const canShow = decision.kind === "flag" && ctx.isIdle() && ctx.sessionManager.getSessionId() === session && latestMessage(ctx.sessionManager) === turn.id;
			record({ state: decision.kind, reason: decision.kind === "unknown" ? decision.reason : decision.kind === "flag" && !canShow ? "Finding saved; turn is no longer at the chat tip" : undefined,
				quote: decision.kind === "flag" ? decision.quote : undefined, link, route: reviewer, generation: revision });
			if (canShow) pi.appendEntry<DecisionRecord>(entryType, { rule: `${watcher.rule}-v1`, watcherId: watcher.id, watcherName: current.name, turnId: turn.id, decision });
		}).catch(() => warn(ctx)).finally(() => {
			timeout.removeEventListener("abort", onTimeout);
			if (jobs.get(watcher.id) === job) jobs.delete(watcher.id);
		});
	}

	pi.on("agent_settled", (event, ctx) => {
		const source = origin;
		origin = undefined;
		if (!source || ("aborted" in event && event.aborted)) return;
		const turn = captureTurn(ctx.sessionManager, source);
		if (!turn) return;
		try {
			const rows = loadWatchers(path).filter(item => isWatcherActive(item, source.sessionId)).slice(0, maxActiveWatchers);
			warned = false;
			for (const row of rows) schedule(ctx, row, source.sessionId, turn);
		} catch { warn(ctx); }
	});
}
