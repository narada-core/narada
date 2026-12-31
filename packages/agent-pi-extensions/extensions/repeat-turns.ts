import { join } from 'node:path';
import { readiness } from './readiness-client.js';
import { newSequence, pickSequence, storeSequence, type Sequence } from './repeat-library.js';
import { getAgentDir, buildSessionContext, DEFAULT_COMPACTION_SETTINGS, estimateTokens, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import { AsyncLocalStorage } from 'node:async_hooks';
import { MAX_ITERATIONS, checkpoint, composeSequence, eligible, latest, operatorEntry, position, preview, savePlan, selectPrompts, type Plan, type Snapshot, type StepOutcome } from './repeat-cycle.js';

// Identity follows the actual dispatch across Pi's async preflight. No tag
// goes into the prompt, history, or provider body.
import type { PromptRef } from './participant-diagnostics.js';
export type DirectRoute = { identity?: string; label?: string; send(onRetry: (outcome: StepOutcome) => void, ref?: PromptRef): Promise<StepOutcome> };
export type RouteQuery = { text: string; identity?: string; route?: DirectRoute };
export type RepeatDispatch = {
	ref?: PromptRef;
	message: string;
	prompt?: string;
	current(): boolean;
	owns(): boolean;
	settle?: (aborted: boolean) => Promise<void>;
};

// Pi displays compaction errors before it calls onError. Skip the request if
// keeping the recent messages would leave no earlier message to summarize.
function nothingToCompact(pi: ExtensionAPI, ctx: ExtensionContext): boolean {
	if (!ctx.sessionManager?.getBranch) return false;
	const branch = ctx.sessionManager.getBranch();
	if (branch.at(-1)?.type === 'compaction') return true;
	type Budget = { keepRecentTokens?: number };
	type SettingsAPI = { getSettings?(): { compaction?: Budget & { modelOverrides?: Record<string, Budget> } } };
	const settings = (pi as SettingsAPI).getSettings?.().compaction;
	const model = ctx.model;
	const override = model && settings?.modelOverrides?.[`${model.provider}/${model.id}`];
	const keep = override?.keepRecentTokens ?? settings?.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
	const { messages } = buildSessionContext(branch);
	let tokens = 0;
	for (let i = messages.length - 1; i > 0; i--) {
		if (messages[i - 1].role === 'compactionSummary') break;
		tokens += estimateTokens(messages[i]);
		if (tokens >= keep) return false;
	}
	return true;
}

function skippedCompaction(error: Error) {
	return /^(?:Compaction failed: )?(?:Nothing to compact \(session too small\)|Already compacted)$/.test(error.message);
}

type RepeatMode = "repeat" | "traverse";

type RepeatState = {
	active: boolean;
	mode: RepeatMode;
	prompt: string;
	objective: string;
	total: number;
	nextIteration: number;
	stopRequested: boolean;
	notifyOnFinish: boolean;
	initialStateEmitted: boolean;
	activeLeaf: string;
	latestTraversalState: string;
	rehydrateOnNextDispatch: boolean;
	treeId: string;
	selectedNodeVersion: number;
	lastTransitionEvent: string;
	inboxCursor: number;
	generation: number;
};

type MariciInboxPollResult = {
	count: number;
	previousCursor: number;
	newCursor: number;
	source: "epistemic_graph_communication";
};

type MariciInboxPollRequest = {
	siteRoot: string;
	sinceSequence: number;
	requestId: string;
	resolve: (result: MariciInboxPollResult) => void;
	reject: (error: Error) => void;
};

const ENTRY_TYPE = "repeat-turns-state";
const STOP_MARKER = "[REPEAT_STOP]";
const MAX_SNAPSHOT_CHARS = 40_000;
const INBOX_POLL_TIMEOUT_MS = 30_000;
const NARADA_MARICI_INBOX_POLL_EVENT = "narada:mcp:marici-inbox-poll";
const TRAVERSAL_PROTOCOL_ID = "marici.issue-tree.turn.v2";
const INTEGER_TOKEN_PATTERN = /(?<![\p{L}\p{N}_])\d+(?![\p{L}\p{N}_])/gu;
const TRAVERSAL_BLOCK_PATTERN = /^- (?:ID:\s*)?([^\r\n—]+?)(?:\s+—[^\r\n]*)?[\r\n][\s\S]*?(?=^- (?:ID:\s*)?[^\r\n—]+(?:\s+—[^\r\n]*)?[\r\n]|(?![\s\S]))/gm;

type RepeatInvocation = { total: number; prompt: string; compactEvery?: number; notifyOnFinish?: boolean };

function repeatOptions(text: string): { rest: string; compactEvery?: number; notifyOnFinish?: boolean } | null {
	const notify = /^--notify(?:\s+|$)/;
	const first = notify.test(text);
	const option = compactOption(text.replace(notify, ''));
	if (!option) return null;
	const last = notify.test(option.rest);
	const rest = option.rest.replace(notify, '');
	if ((first && last) || /^--(?:notify|compact-every)(?:\s|=|$)/.test(rest)) return null;
	return first || last ? { ...option, notifyOnFinish: true, rest } : option;
}

function compactOption(text: string) {
	if (!/^--compact-every(?:\s|=|$)/.test(text)) return { rest: text };
	const match = /^--compact-every\s+(\d+)(?:\s+([\s\S]+))?$/.exec(text);
	if (!match || !validRepeatCount(Number(match[1]))) return null;
	const rest = match[2] ?? "";
	if (/^--compact-every(?:\s|=|$)/.test(rest)) return null;
	return { compactEvery: Number(match[1]), rest };
}

export function parseRepeatInvocation(args: string): RepeatInvocation | null {
	const text = args.trim();
	if (!text) return null;
	const explicit = text.match(/^(\d+)\s+([\s\S]+)$/);
	if (explicit) {
		const option = repeatOptions(explicit[2]);
		if (!option?.rest) return null;
		const { rest: prompt, ...settings } = option;
		return { total: Number(explicit[1]), prompt, ...settings };
	}
	if (/^--(?:compact-every|notify)(?:\s|=|$)/.test(text)) return null;
	const integerTokens = [...text.matchAll(INTEGER_TOKEN_PATTERN)];
	if (integerTokens.length !== 1) return null;
	return { total: Number(integerTokens[0][0]), prompt: text };
}

export const validRepeatCount = (total: number) => Number.isSafeInteger(total) && total >= 1 && total <= MAX_ITERATIONS;

export function parseRepeatCycleInvocation(args: string) {
	const match = /^(\d+)\s+(\d+)(?:\s+([\s\S]+))?$/.exec(args.trim());
	if (!match) return null;
	const flags = match[3]?.split(/\s+/) ?? [];
	const yes = flags.indexOf('--yes');
	if (yes !== -1) flags.splice(yes, 1);
	const option = repeatOptions(flags.join(' '));
	if (!option || option.rest) return null;
	const { rest, ...settings } = option;
	const count = Number(match[1]), cycles = Number(match[2]);
	const total = count * cycles;
	return count >= 1 && cycles >= 1 && validRepeatCount(total) ? { count, total, ...settings, ...(yes !== -1 ? { yes: true } : {}) } : null;
}

function compactChoices(total: number) {
	return [1, 2, 5, 10, 20, 25, 50, 100].filter(n => n < total).map(n => {
		const times = Math.floor((total - 1) / n);
		const label = n === 1 ? 'After each iteration except the last' : `Every ${n} iterations`;
		return { n, label, description: `${times} compaction${times === 1 ? '' : 's'}` };
	});
}

// Pi replaces the entire argument prefix, not just the option under the cursor.
function repeatCompletions(prefix: string, cycle = false, bell = false) {
	const match = (cycle ? /^(\d+ +\d+) +(.*)$/ : /^(\d+) +(.*)$/).exec(prefix);
	if (!match) return null;
	const total = cycle ? parseRepeatCycleInvocation(match[1])?.total : Number(match[1]);
	if (!total || !validRepeatCount(total)) return null;
	const leading = /^(--notify|--compact-every +\d+) +/.exec(match[2]);
	const counts = match[1] + (leading ? ` ${leading[1]}` : '');
	const partial = match[2].slice(leading?.[0].length ?? 0);
	const choices = !leading?.[1].startsWith('--compact') && '--compact-every '.startsWith(partial) ? compactChoices(total) : [];
	const items = choices.map(({ n, label, description }) => ({
		value: `${counts} --compact-every ${n}${cycle ? '' : ' '}`, label: `--compact-every ${n}`, description: `${label} · ${description}`,
	}));
	if (choices.length && choices.length < total - 1 && partial !== '--compact-every ') {
		items.push({ value: `${counts} --compact-every `, label: '--compact-every …', description: `Enter 1–${total - 1}` });
	}
	if (!bell && leading?.[1] !== '--notify' && '--notify'.startsWith(partial)) {
		items.unshift({ value: `${counts} --notify `, label: '--notify', description: 'Ring once at the end' });
	}
	return items.length ? items : null;
}

async function insertRepeat(ctx: ExtensionContext, prefix: string, cycle: boolean) {
	const session = ctx.sessionManager.getSessionId();
	let text = prefix;
	if (!cycle) {
		const prompt = (await ctx.ui.input('Prompt to repeat'))?.trim();
		if (!prompt || session !== ctx.sessionManager.getSessionId()) return false;
		text += ` ${prompt}`;
	}
	if (ctx.ui.getEditorText()) {
		ctx.ui.notify('The editor contains text. Repeat setup did not replace it.', 'warning');
		return true;
	}
	ctx.ui.setEditorText(text);
	ctx.ui.notify('Check the command and press Enter to start.', 'info');
	return true;
}

async function prepareRepeat(ctx: ExtensionContext, command: string, library: string): Promise<Plan | undefined> {
	const cycle = command === 'repeat-cycle';
	const session = ctx.sessionManager.getSessionId();
	const number = async (title: string, max: number) => {
		while (true) {
			const text = (await ctx.ui.input(`${title} (1–${max})`))?.trim();
			if (!text) return;
			if (/^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= max) return Number(text);
			ctx.ui.notify(`Enter a whole number from 1 to ${max}.`, 'warning');
		}
	};
	let entry: Sequence | undefined;
	if (cycle) {
		const source = await ctx.ui.select('Repeat cycle', ['Create sequence', 'Saved sequences', 'Use recent prompts', 'Cancel']);
		if (source === 'Saved sequences') {
			const saved = await pickSequence(ctx, library, MAX_ITERATIONS);
			if (!saved) return;
			if (saved.review) return saved.entry.plan;
			entry = saved.entry;
			storeSequence(library, entry);
		} else if (source === 'Create sequence') {
			entry = await newSequence(ctx);
			if (!entry) return;
		} else if (source !== 'Use recent prompts') return;
	}
	if (entry) {
		const draft = entry;
		const save = () => {
			draft.plan.total = draft.plan.prompts.length;
			draft.plan.compactEvery = 0;
			storeSequence(library, draft);
		};
		if (!await composeSequence(ctx, MAX_ITERATIONS, draft.name, draft.plan.prompts, save)) return;
	}
	let count = entry?.plan.prompts.length ?? await number(cycle ? 'Number of recent prompts' : 'Number of iterations', MAX_ITERATIONS);
	if (!count) return;
	let cycles = cycle ? await number('Number of cycles', Math.floor(MAX_ITERATIONS / count)) : 1;
	if (!cycles) return;
	let total = count * cycles;
	let interval = 0;
	let notify = entry?.plan.notify ?? command === 'repeat-then-notify';
	while (ctx.sessionManager.getSessionId() === session) {
		if (entry) {
			Object.assign(entry.plan, { total, compactEvery: interval, notify });
			storeSequence(library, entry);
		}
		const bell = `--notify · ${notify ? 'On' : 'Off'} ›`;
		const compact = total === 1 ? '--compact-every · Increase count to 2 or more ›' : `--compact-every · ${interval ? `Every ${interval} (${Math.floor((total - 1) / interval)} scheduled)` : 'Off'} ›`;
		const done = entry ? 'Review sequence' : 'Insert command';
		const action = await ctx.ui.select(`Repeat options · ${total} iteration${total === 1 ? '' : 's'}`, entry ? [done, bell, compact, 'Save and close'] : [bell, compact, done]);
		if (action === 'Save and close') return;
		if (!action) return;
		if (action === done) {
			if (ctx.sessionManager.getSessionId() !== session) return;
			if (entry) return entry.plan;
			const counts = cycle ? `${count} ${cycles}` : `${count}`;
			const option = interval ? ` --compact-every ${interval}` : '';
			const name = !notify && command === 'repeat-then-notify' ? 'repeat' : command;
			const flag = notify && name !== 'repeat-then-notify' ? ' --notify' : '';
			if (await insertRepeat(ctx, `/${name} ${counts}${flag}${option}`, cycle)) return;
			continue;
		}
		if (action === bell) {
			const on = 'On · Ring once at the end';
			const selected = await ctx.ui.select('Notification · --notify', [on, 'Off · No repeat bell']);
			if (selected) notify = selected === on;
			continue;
		}
		if (total === 1) {
			const next = await number(cycle ? 'Number of cycles' : 'Number of iterations', MAX_ITERATIONS);
			if (!next || next === 1) continue;
			if (cycle) cycles = next;
			else count = next;
			total = count * cycles;
		}
		const choices = compactChoices(total);
		const labels = choices.map(c => `${c.label} · ${c.description}`);
		const options = ['No scheduled compaction', ...labels];
		if (choices.length < total - 1) options.push('Custom interval…');
		const choice = await ctx.ui.select(`Context compaction · ${total} iterations`, options);
		if (!choice) continue;
		if (choice === options[0]) interval = 0;
		else interval = choices[labels.indexOf(choice)]?.n ?? await number('Compact every N iterations', total - 1) ?? interval;
	}
	return undefined;
}

function traversalBlocks(text: string): Map<string, string> {
	const blocks = new Map<string, string>();
	for (const match of text.matchAll(TRAVERSAL_BLOCK_PATTERN)) {
		const id = match[1]?.trim();
		if (id) blocks.set(id, match[0].trimEnd());
	}
	return blocks;
}

function serializeTraversalBlocks(blocks: Map<string, string>): string {
	if (blocks.size === 0) return "";
	return `TRAVERSAL_STATE\n\n${[...blocks.values()].join("\n\n")}`;
}

const emptyState = (): RepeatState => ({
	active: false,
	mode: "repeat",
	prompt: "",
	objective: "",
	total: 0,
	nextIteration: 1,
	stopRequested: false,
	notifyOnFinish: false,
	initialStateEmitted: false,
	activeLeaf: "",
	latestTraversalState: "",
	rehydrateOnNextDispatch: false,
	treeId: "",
	selectedNodeVersion: 0,
	lastTransitionEvent: "",
	inboxCursor: 0,
	generation: 0,
});

function restoredState(data: unknown): RepeatState | null {
	if (!data || typeof data !== "object") return null;
	const candidate = { ...emptyState(), ...(data as Partial<RepeatState>) };
	const safeInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
	if (candidate.mode !== "repeat" && candidate.mode !== "traverse") return null;
	if (typeof candidate.active !== "boolean" || typeof candidate.prompt !== "string" || typeof candidate.objective !== "string") return null;
	if (!safeInteger(candidate.total) || candidate.total < 0 || candidate.total > MAX_ITERATIONS) return null;
	if (!safeInteger(candidate.nextIteration) || candidate.nextIteration < 1 || candidate.nextIteration > MAX_ITERATIONS + 1) return null;
	if (candidate.active && (candidate.total < 1 || candidate.nextIteration > candidate.total + 1)) return null;
	if (typeof candidate.stopRequested !== "boolean" || typeof candidate.notifyOnFinish !== "boolean" || typeof candidate.initialStateEmitted !== "boolean") return null;
	if (candidate.active && !candidate.prompt.trim()) return null;
	if (typeof candidate.activeLeaf !== "string" || typeof candidate.latestTraversalState !== "string" || candidate.latestTraversalState.length > MAX_SNAPSHOT_CHARS) return null;
	if (candidate.latestTraversalState && !traversalSnapshot(candidate.latestTraversalState)) return null;
	if (typeof candidate.rehydrateOnNextDispatch !== "boolean" || typeof candidate.treeId !== "string" || typeof candidate.lastTransitionEvent !== "string") return null;
	if (!safeInteger(candidate.selectedNodeVersion) || candidate.selectedNodeVersion < 0) return null;
	if (!safeInteger(candidate.inboxCursor) || candidate.inboxCursor < 0) return null;
	if (!safeInteger(candidate.generation) || candidate.generation < 0) return null;
	return candidate;
}

export function requestMariciInboxPoll(
	pi: Pick<ExtensionAPI, "events">,
	sinceSequence: number,
	siteRoot = process.cwd(),
	signal?: AbortSignal,
): Promise<MariciInboxPollResult> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout>;
		const onAbort = (): void => finish(reject, new Error("Marici inbox poll aborted"));
		const finish = <T>(callback: (value: T) => void, value: T): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			callback(value);
		};
		const request: MariciInboxPollRequest = {
			siteRoot,
			sinceSequence,
			requestId: `repeat-turns-${Date.now()}-${Math.random().toString(16).slice(2)}`,
			resolve: (result) => finish(resolve, result),
			reject: (error) => finish(reject, error),
		};
		timer = setTimeout(
			() => finish(reject, new Error(`Marici inbox poll timed out after ${INBOX_POLL_TIMEOUT_MS}ms`)),
			INBOX_POLL_TIMEOUT_MS,
		);
		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			pi.events.emit(NARADA_MARICI_INBOX_POLL_EVENT, request);
		} catch (error) {
			finish(reject, error instanceof Error ? error : new Error(String(error)));
		}
	});
}

function assistantText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const candidate = message as { role?: string; content?: unknown };
	if (candidate.role !== "assistant") return "";
	if (typeof candidate.content === "string") return candidate.content;
	if (!Array.isArray(candidate.content)) return "";
	return candidate.content
		.map((part) => {
			if (!part || typeof part !== "object") return "";
			const value = part as { type?: string; text?: string };
			return value.type === "text" && typeof value.text === "string" ? value.text : "";
		})
		.join("\n");
}

export function traversalSnapshot(text: string): string {
	const heading = text.match(/^[ \t]*TRAVERSAL_STATE[ \t]*(?:\r)?$/mi);
	if (!heading || heading.index === undefined) return "";
	const snapshot = text.slice(heading.index).trim();
	if (snapshot.length > MAX_SNAPSHOT_CHARS || traversalBlocks(snapshot).size === 0) return "";
	return snapshot;
}

export function mergeTraversalSnapshot(previous: string, update: string): string {
	const updateBlocks = traversalBlocks(update);
	if (updateBlocks.size === 0) return previous;

	const blocks = traversalBlocks(previous);
	for (const [id, block] of updateBlocks) blocks.set(id, block);
	const merged = serializeTraversalBlocks(blocks);
	if (merged.length > MAX_SNAPSHOT_CHARS) return previous || (update.length <= MAX_SNAPSHOT_CHARS ? update : "");
	return merged;
}

function parseLabel(text: string, label: string): string {
	const match = text.match(new RegExp(`^${label}:\\s*(.+)$`, "mi"));
	return match?.[1]?.trim() ?? "";
}

export function parsePointerField(text: string, field: string): string {
	const line = text.match(/^LEAF_UPDATE:\s*(.+)$/mi)?.[1] ?? "";
	const match = line.match(new RegExp(`(?:^|\\|)\\s*${field}=([^|]+)`, "i"));
	return match?.[1]?.trim() ?? "";
}

export function transitionEventPointer(text: string): string {
	const pointer = parsePointerField(text, "graph");
	return /^ev-[A-Za-z0-9-]+$/.test(pointer) ? pointer : "";
}

export function finalPathNode(path: string): string {
	const nodes = path.split(/\s*(?:>|→)\s*/).map((value) => value.trim()).filter(Boolean);
	return nodes.at(-1) ?? "";
}

export function traversalIsTerminal(snapshot: string): boolean {
	const statuses = [...snapshot.matchAll(/^\s*status:\s*([^\r\n]+)$/gmi)].map((match) => match[1].trim().toLowerCase());
	if (statuses.length === 0) return false;
	return statuses.every((status) => /^(completed|falsified|exhausted|superseded|cancelled|terminal)\b/.test(status));
}

export function repeatStopReason(text: string): string | null {
	const finalLine = text.trimEnd().split(/\r?\n/).at(-1)?.trim() ?? "";
	const match = finalLine.match(/(?:^|\s)\[REPEAT_STOP(?:\s+reason="([^"\r\n]+)")?\]$/);
	if (!match) return null;
	return match[1]?.trim() || "agent requested stop";
}

function emitWindowsTerminalBell(ctx: ExtensionContext): void {
	if (process.platform !== "win32" || ctx.mode !== "tui") return;
	try {
		// BEL delegates to the configured Windows terminal bell without spawning a shell.
		process.stdout.write("\x07");
	} catch {
		// Notification is best effort and must not change repeat state.
	}
}

export default function (pi: ExtensionAPI, library = join(getAgentDir(), 'repeat-sequences')) {
	let state = emptyState();
	let lastAssistantRequestedStop = false;
	let lastAssistantStopReason = "";
	let dispatching = false;
	let awaitingAgentStart = false;
	let shareRepeat = false;
	const ownership = new AsyncLocalStorage<RepeatDispatch>();
	let participantDispatch: RepeatDispatch | undefined;
	let interveningRun = false;
	let iterationStarted = false;
	let iterationProducedAssistant = false;
	let runtimeGeneration = 0;
	let disposed = false;
	pi.events?.on?.('narada:scheduler-check', hold => {
		if (!disposed && state.active && typeof hold === 'function') hold();
	});
	let inboxPollController: AbortController | undefined;
	let notifyOnAgentEnd = false;
	const recentPrompts: string[] = [];
	let pendingInputs = new WeakMap<object, string>();
	function remember(text: string) {
		pi.appendEntry(operatorEntry, text);
		recentPrompts.push(text);
		if (recentPrompts.length > MAX_ITERATIONS) recentPrompts.shift();
	}
	function receiptOf(event: object) {
		return 'submissionReceipt' in event && event.submissionReceipt && typeof event.submissionReceipt === 'object' ? event.submissionReceipt : undefined;
	}
	let automaticCompact = false;
	pi.events?.on?.('narada:threshold-main', active => { automaticCompact = active === true; });
	let cycle: Snapshot | undefined;
	const gate = readiness(pi, 'Repeat');
	let wake: NodeJS.Timeout | undefined;
	function clearWake() { clearTimeout(wake); wake = undefined; }
	let cycleWaitingForThreshold = false;
	// Pi can report idle while an earlier participant turn is still publishing.
	// Track the actual work, including turns started by an intervening reply.
	const participants = new Set<Promise<unknown>>();
	pi.events?.on?.('narada:participant-work', value => {
		if (disposed || !(value instanceof Promise)) return;
		participants.add(value);
		const done = () => { participants.delete(value); };
		void value.then(done, done);
	});
	let settling: RepeatDispatch | undefined;
	let monitor: NodeJS.Timeout | undefined;
	function stopMonitor() {
		clearInterval(monitor);
		monitor = undefined;
	}
	function watchCycle(ctx: ExtensionContext) {
		stopMonitor();
		let idleTicks = 0;
		const watched = cycle;
		let step = state.nextIteration;
		monitor = setInterval(() => {
			if (disposed || !state.active || cycle !== watched) return stopMonitor();
			if (step !== state.nextIteration) {
				step = state.nextIteration;
				idleTicks = 0;
			}
			updateStatus(ctx);
			if (dispatching || compacting || settling || cycleWaitingForThreshold || queuedCompact !== undefined ||
				participants.size || !ctx.isIdle() || ctx.hasPendingMessages?.()) {
				idleTicks = 0;
				return;
			}
			if (++idleTicks < 15) return;
			idleTicks = 0;
			// Only a recorded checkpoint authorizes automatic continuation.
			if (!awaitingAgentStart && !iterationStarted && watched && state.nextIteration === watched.completed + 1) {
				void afterSettlement(ctx);
				return;
			}
			finish(ctx, 'Pi is idle but prompt completion is unconfirmed. Check the chat before /repeat-resume. The prompt can run again.', 'aborted');
		}, 1000);
		monitor.unref?.();
	}
	let compactEvery = 0;
	let compactDue = false;
	let compacting: symbol | undefined;

	function resetCompaction() {
		gate.cancel();
		clearWake();
		stopMonitor();
		settling = undefined;
		interveningRun = false;
		compactEvery = 0;
		compactDue = false;
		compacting = undefined;
	}

	let queuedCompact: string | undefined;
	pi.on("input", (event, ctx) => {
		// During streaming Pi treats built-in commands as follow-up text.
		const text = event.text.trim();
		if (event.source === 'interactive' && 'streamingBehavior' in event && event.streamingBehavior === 'followUp' && /^\/compact(?:\s|$)/.test(text)) {
			const instructions = text.slice('/compact'.length).trim();
			queuedCompact = [queuedCompact, instructions].filter(Boolean).join('\n');
			ctx.ui.setStatus('queued-compact', 'Compaction queued');
			return { action: 'handled' };
		}
		if (event.source === 'interactive' && eligible(event.text) && !event.images?.length) {
			// On the patched runtime a withdrawn or intercepted prompt never starts.
			const receipt = receiptOf(event);
			if (receipt) pendingInputs.set(receipt, event.text);
			else remember(event.text);
		}
		return undefined;
	});

	pi.on('message_start', event => {
		const receipt = receiptOf(event);
		if (!receipt || event.message.role !== 'user') return;
		const text = pendingInputs.get(receipt);
		pendingInputs.delete(receipt);
		if (text) remember(text);
	});

	function persist(): void {
		pi.appendEntry(ENTRY_TYPE, { ...state });
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!state.active) {
			ctx.ui.setStatus("repeat-turns", undefined);
			return;
		}
		if (cycle) {
			const phase = compacting ? 'Compacting' : cycleWaitingForThreshold ? 'Waiting for context follow-up'
				: settling ? 'Waiting for participant replies'
				: interveningRun ? 'Waiting for another Main turn'
				: iterationStarted ? (ctx.isIdle() ? 'Waiting for Main to finish the turn' : 'Main running')
				: participants.size ? `Waiting for participant work (${participants.size})`
				: ctx.hasPendingMessages?.() ? 'Waiting for queued messages'
				: awaitingAgentStart ? 'Waiting for prompt start'
				: !ctx.isIdle() ? 'Waiting for Pi to become idle' : 'Preparing next prompt';
			ctx.ui.setStatus('repeat-turns', `${position(cycle, cycle.phase === 'recipient' ? cycle.completed - 1 : cycle.completed)} · ${phase}`);
			return;
		}
		const completed = state.nextIteration - 1;
		const leaf = state.mode === "traverse" && state.activeLeaf ? ` · ${state.activeLeaf}` : "";
		ctx.ui.setStatus("repeat-turns", `${state.mode} ${completed}/${state.total}${leaf}`);
	}

	function consumeFinishNotification(): boolean {
		const notifyOnFinish = state.notifyOnFinish;
		state.notifyOnFinish = false;
		return notifyOnFinish;
	}

	function reportRepeatResult(status: "finished" | "failed" | "aborted" | "replaced", reason: string): void {
		if (state.mode !== "repeat") return;
		pi.events?.emit("narada:repeat-result", { generation: state.generation, prompt: state.prompt, status, reason });
	}

	function finish(ctx: ExtensionContext, reason: string, outcome: "finished" | "aborted" | "failed" = reason === "cancelled" ? "aborted" : "finished"): void {
		resetCompaction();
		if (cycle && !cycle.closed && (outcome === 'finished' || reason === 'cancelled')) checkpoint(pi, cycle, cycle.completed, 'stopped');
		const notifyOnFinish = consumeFinishNotification();
		inboxPollController?.abort();
		inboxPollController = undefined;
		state.active = false;
		state.stopRequested = false;
		awaitingAgentStart = false;
		iterationStarted = false;
		iterationProducedAssistant = false;
		lastAssistantRequestedStop = false;
		lastAssistantStopReason = "";
		persist();
		updateStatus(ctx);
		ctx.ui.notify(`Repeat stopped: ${reason}`, outcome === "failed" ? "error" : "info");
		if (notifyOnFinish) emitWindowsTerminalBell(ctx);
		reportRepeatResult(outcome, reason);
	}

	function supersedeActiveRun(ctx: ExtensionContext): number {
		resetCompaction();
		shareRepeat = false;
		cycle = undefined;
		cycleWaitingForThreshold = false;
		inboxPollController?.abort();
		inboxPollController = undefined;
		if (state.active) reportRepeatResult("replaced", "A new run replaced the repeat.");
		state.generation += 1;
		if (!state.active) return state.generation;
		state.active = false;
		state.stopRequested = false;
		awaitingAgentStart = false;
		iterationStarted = false;
		iterationProducedAssistant = false;
		lastAssistantRequestedStop = false;
		lastAssistantStopReason = "";
		persist();
		updateStatus(ctx);
		return state.generation;
	}

	function directRoute(text: string, identity?: string): DirectRoute | undefined {
		const query: RouteQuery = { text, identity };
		pi.events?.emit('narada:repeat-recipient', query);
		return query.route;
	}

	async function dispatchNext(ctx: ExtensionContext): Promise<void> {
		if (disposed || !state.active || dispatching || awaitingAgentStart || iterationStarted || compacting) return;
		if (state.stopRequested) {
			finish(ctx, "cancelled");
			return;
		}
		if (!gate.ready(ctx, participants.size > 0)) {
			updateStatus(ctx);
			return afterSettlement(ctx);
		}
		if (cycle?.phase === 'recipient') {
			checkpoint(pi, cycle, cycle.completed, 'conversation');
			if (lastAssistantRequestedStop) return finish(ctx, lastAssistantStopReason || `agent emitted ${STOP_MARKER}`);
		}
		if (state.nextIteration > state.total) {
			const resumable = state.mode === "traverse"
				? `budget exhausted; traversal remains resumable${state.activeLeaf ? ` at ${state.activeLeaf}` : ""}`
				: "completed";
			finish(ctx, resumable);
			return;
		}

		if (compactDue) {
			if (!ctx.isIdle()) return;
			compactDue = false;
			const ticket = compacting = Symbol();
			updateStatus(ctx);
			const done = (error?: Error) => {
				if (ticket !== compacting || disposed || !state.active) return;
				compacting = undefined;
				if (error && !skippedCompaction(error)) finish(ctx, `compaction failed: ${error.message}`, "failed");
				else if (ctx.isIdle()) void dispatchNext(ctx);
				else void afterSettlement(ctx);
			};
			// Return from agent_settled before Pi finishes its abort/idle handshake.
			try {
				if (nothingToCompact(pi, ctx)) done();
				else ctx.compact({ onComplete: () => done(), onError: done });
			} catch (error) {
				done(error instanceof Error ? error : new Error(String(error)));
			}
			return;
		}

		dispatching = true;
		const generation = state.generation;
		const runtime = runtimeGeneration;
		const isStale = (): boolean => disposed || runtime !== runtimeGeneration || generation !== state.generation;
		const iteration = state.nextIteration;
		let inboxLine = "";
		let polledCursor = state.inboxCursor;
		if (state.mode === "traverse") {
			const previousCursor = state.inboxCursor;
			const pollController = new AbortController();
			inboxPollController = pollController;
			try {
				const result = await requestMariciInboxPoll(pi, previousCursor, ctx.cwd, pollController.signal);
				if (isStale() || !state.active) {
					dispatching = false;
					if (!isStale() && state.active && ctx.isIdle()) void dispatchNext(ctx);
					return;
				}
				if (
					!Number.isSafeInteger(result.count) || result.count < 0 ||
					!Number.isSafeInteger(result.previousCursor) || !Number.isSafeInteger(result.newCursor) ||
					result.previousCursor !== previousCursor || result.newCursor < previousCursor
				) {
					throw new Error("Marici inbox poll returned an invalid cursor interval");
				}
				polledCursor = result.newCursor;
				inboxLine = result.count > 0
					? `NEW_MESSAGES: ${result.count} since_sequence=${previousCursor} through_sequence=${polledCursor}`
					: "";
			} catch (error) {
				if (isStale() || !state.active) {
					dispatching = false;
					if (!isStale() && state.active && ctx.isIdle()) void dispatchNext(ctx);
					return;
				}
				inboxLine = "NEW_MESSAGES: unavailable";
				const detail = (error instanceof Error ? error.message : String(error)).slice(0, 300);
				ctx.ui.notify(`Marici opening inbox poll unavailable; cursor ${previousCursor} retained: ${detail}`, "warning");
			} finally {
				if (inboxPollController === pollController) inboxPollController = undefined;
			}
		}
		if (isStale() || !state.active || state.stopRequested) {
			dispatching = false;
			if (!isStale() && state.stopRequested && state.active) finish(ctx, "cancelled");
			else if (!isStale() && state.active && ctx.isIdle()) void dispatchNext(ctx);
			return;
		}

		const isTraversalContinuation = state.mode === "traverse" && state.initialStateEmitted;
		const body = isTraversalContinuation
			? [
				`Continue graph-backed programme with tree=${state.treeId || "resolve-by-objective"}, selected=${state.activeLeaf || "read-frontier"}, version=${state.selectedNodeVersion || "read-current"}, last_event=${state.lastTransitionEvent || "not-returned-by-transition"}.`,
				`Apply traversal protocol ${TRAVERSAL_PROTOCOL_ID} from the initial dispatch: one fresh resume, one substantive leaf, one idempotent transition, one distinct closing Marici inbox poll, then compact ACTIVE_PATH and LEAF_UPDATE lines. A transition admission without an event id is graph=admitted; do not add a resume call.`,
			].join("\n")
			: state.prompt;
		const message = [
			body,
			...(state.mode === "traverse"
				? ["", "The pre-dispatch inbox poll is the opening inbox check. Perform a distinct closing Marici inbox poll during the agent turn to reconcile arrivals during work.", ...(inboxLine ? [inboxLine] : [])]
				: [""]),
			`Iteration ${iteration} of ${state.total}.`,
			"Complete one substantive agent turn using freshly read mutable state.",
			...(state.mode === "traverse"
				? []
				: [`Emit ${STOP_MARKER} only if the objective is complete, explicitly cancelled, or has no nonredundant executable continuation. If stopping, put it (optionally with reason="...") at the end of the final line; do not continue after it.`]),
		].join("\n");

		// The traversal inbox poll can yield to another source.
		const release = gate.reserve(ctx);
		if (!release) {
			dispatching = false;
			return afterSettlement(ctx);
		}
		awaitingAgentStart = true;
		iterationStarted = false;
		iterationProducedAssistant = false;
		lastAssistantRequestedStop = false;
		lastAssistantStopReason = "";
		try {
			const index = cycle ? (iteration - 1) % cycle.prompts.length : 0;
			const step = cycle?.prompts[index];
			const identity = cycle?.recipients?.[index];
			const ref = cycle && { plan: cycle.id, step: iteration };
			const route = shareRepeat && identity !== null ? directRoute(step ?? state.prompt, identity) : undefined;
			if (identity || route) {
				// No Main submission or synthetic agent events for a direct request.
				awaitingAgentStart = false;
				release();
				const plan = cycle;
				let outcome: StepOutcome = 'unavailable';
				if (!route || (identity && route.identity !== identity)) ctx.ui.notify('The intended participant is unavailable. Step skipped.', 'warning');
				else outcome = await route.send(result => {
					if (plan && !isStale() && cycle === plan) pi.appendEntry('narada:cycle-retry-v1', { id: plan.id, step: iteration, outcome: result });
				}, ref);
				if (isStale() || !state.active) return;
				if (plan) checkpoint(pi, plan, iteration, 'recipient', outcome);
				state.nextIteration = iteration + 1;
				persist();
				dispatching = false;
				completeStep(ctx, false);
				if (state.active) await afterSettlement(ctx);
				return;
			}
			const dispatch: RepeatDispatch = {
				ref, message: step ?? message,
				prompt: shareRepeat ? (step ?? state.prompt) : undefined,
				current: () => participantDispatch === dispatch && awaitingAgentStart && !isStale(),
				owns: () => ownership.getStore() === dispatch,
			};
			participantDispatch = dispatch;
			pi.events?.emit('narada:repeat-dispatch', dispatch);
			ownership.run(dispatch, () => pi.sendUserMessage(dispatch.message));
			if (isStale() || !state.active) return;
			state.nextIteration = iteration + 1;
			if (state.mode === "traverse") {
				state.inboxCursor = polledCursor;
				state.initialStateEmitted = true;
				state.rehydrateOnNextDispatch = false;
			}
			persist();
			updateStatus(ctx);
		} catch (error) {
			release();
			if (isStale()) return;
			awaitingAgentStart = false;
			iterationStarted = false;
			persist();
			if (cycle) finish(ctx, `dispatch failed before iteration ${iteration}: ${String(error)}`, 'failed');
			else ctx.ui.notify(`Repeat dispatch failed without consuming iteration ${iteration}: ${String(error)}`, "error");
		} finally {
			dispatching = false;
			if (!disposed && runtime === runtimeGeneration && generation !== state.generation && state.active && ctx.isIdle()) void dispatchNext(ctx);
		}
	}

	let stopListening: (() => void) | undefined;
	pi.on("session_start", async (_event, ctx) => {
		participants.clear();
		stopListening?.();
		stopListening = pi.events?.on?.('narada:participant-interrupt', () => {
			if (!state.active || !shareRepeat) return;
			state.stopRequested = true;
			persist();
			if (ctx.isIdle()) finish(ctx, 'cancelled');
		});
		inboxPollController?.abort();
		inboxPollController = undefined;
		runtimeGeneration += 1;
		disposed = false;
		participantDispatch = undefined;
		shareRepeat = false;
		queuedCompact = undefined;
		ctx.ui.setStatus('queued-compact', undefined);
		resetCompaction();
		cycleWaitingForThreshold = false;
		dispatching = false;
		state = emptyState();
		recentPrompts.length = 0;
		pendingInputs = new WeakMap();
		automaticCompact = false;
		cycle = undefined;
		lastAssistantRequestedStop = false;
		lastAssistantStopReason = "";
		awaitingAgentStart = false;
		iterationStarted = false;
		iterationProducedAssistant = false;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
			const restored = restoredState(entry.data);
			if (restored) state = restored;
		}
		cycle = latest(ctx);
		if (state.active) {
			state.active = false;
			state.stopRequested = false;
			state.notifyOnFinish = false;
			state.rehydrateOnNextDispatch = state.mode === "traverse";
			persist();
			ctx.ui.notify(state.mode === "traverse" ? "Interrupted traversal recovered as resumable." : "Interrupted repeat recovered as stopped.", "warning");
		}
		if (cycle && !cycle.closed) ctx.ui.notify(`Interrupted cycle: ${cycle.completed}/${cycle.total} steps recorded. Check the chat.`, 'warning');
		cycle = undefined;
		updateStatus(ctx);
	});

	pi.on("session_tree", (_, ctx) => {
		pendingInputs = new WeakMap();
		if (state.active && cycle) finish(ctx, 'session branch changed', 'aborted');
		if (!state.active) runtimeGeneration++;
		cycle = undefined;
	});

	pi.on("session_shutdown", async () => {
		stopListening?.();
		stopListening = undefined;
		disposed = true;
		participantDispatch = undefined;
		resetCompaction();
		runtimeGeneration += 1;
		inboxPollController?.abort();
		inboxPollController = undefined;
		dispatching = false;
		awaitingAgentStart = false;
		iterationStarted = false;
		iterationProducedAssistant = false;
	});

	pi.on('session_before_compact', (_, ctx) => {
		if (state.active && cycle) ctx.ui.setStatus('repeat-turns', `${position(cycle, cycle.completed)} · Compacting`);
	});
	pi.on('session_compact', (_, ctx) => {
		if (state.active && cycle) updateStatus(ctx);
	});
	pi.on('session_compact_failed', (event, ctx) => {
		// Explicit compaction has its own completion callbacks. Do not race them.
		if (!state.active || !cycle || compacting || event.willRetry || (event.reason === 'manual' && !automaticCompact)) return;
		finish(ctx, `compaction failed: ${event.errorMessage ?? 'cancelled'}. Check the chat before /repeat-resume.`, 'failed');
	});

	// Pi drains submissions made during settlement before it starts the next
	// iteration. An intervening user turn must not consume that iteration.
	pi.on('before_agent_start', event => {
		interveningRun = awaitingAgentStart && !!participantDispatch &&
			(event.messageType !== 'user' || !participantDispatch.owns());
	});
	pi.on("agent_start", async () => {
		if (interveningRun || disposed || !state.active || !awaitingAgentStart) return;
		awaitingAgentStart = false;
		iterationStarted = true;
		iterationProducedAssistant = false;
	});

	pi.on("agent_end", async (event, ctx) => {
		if (notifyOnAgentEnd) emitWindowsTerminalBell(ctx);
		if (disposed || !state.active || !iterationStarted || state.mode !== "repeat") return;
		const messages = Array.isArray(event.messages) ? event.messages : [];
		for (let index = messages.length - 1; index >= 0; index -= 1) {
			const message = messages[index];
			if (cycle && message?.role === 'assistant' && message.stopReason && message.stopReason !== 'stop') {
				iterationProducedAssistant = false;
				break;
			}
			const text = assistantText(message);
			if (!text) continue;
			iterationProducedAssistant = true;
			const stopReason = repeatStopReason(text);
			if (stopReason) {
				lastAssistantRequestedStop = true;
				lastAssistantStopReason = stopReason;
			}
			break;
		}
	});

	pi.on("message_end", async (event, ctx) => {
		if (disposed || !state.active || !iterationStarted) return;
		if (cycle && event.message.role === 'assistant' && event.message.stopReason && event.message.stopReason !== 'stop') {
			iterationProducedAssistant = false;
			return;
		}
		const text = assistantText(event.message);
		if (!text) return;
		iterationProducedAssistant = true;
		const stopReason = repeatStopReason(text);
		if (stopReason && (state.mode !== "traverse" || stopReason !== "agent requested stop")) {
			lastAssistantRequestedStop = true;
			lastAssistantStopReason = stopReason;
		}
		if (state.mode !== "traverse") return;

		const snapshot = traversalSnapshot(text);
		if (snapshot) state.latestTraversalState = mergeTraversalSnapshot(state.latestTraversalState, snapshot);
		else if (text.includes("TRAVERSAL_STATE")) ctx.ui.notify("Traversal-state update exceeded the bounded snapshot contract or was malformed; prior canonical state was preserved.", "warning");
		const selectedObjective = parseLabel(text, "ROOT_OBJECTIVE");
		if (selectedObjective) state.objective = selectedObjective;
		const activePath = parseLabel(text, "ACTIVE_PATH");
		if (activePath) state.activeLeaf = finalPathNode(activePath);
		const treeId = parsePointerField(text, "tree");
		if (treeId) state.treeId = treeId;
		const version = Number(parsePointerField(text, "version"));
		if (Number.isSafeInteger(version) && version > 0) state.selectedNodeVersion = version;
		const eventId = transitionEventPointer(text);
		if (eventId) state.lastTransitionEvent = eventId;
		persist();
		updateStatus(ctx);
	});

	pi.events?.on?.('narada:threshold-released', ctx => {
		if (!cycleWaitingForThreshold || !state.active || disposed) return;
		cycleWaitingForThreshold = false;
		void afterSettlement(ctx as ExtensionContext);
	});

	function holdCycle(event: object, ctx: ExtensionContext): boolean {
		if ((!cycle && !compactDue && !cycleWaitingForThreshold) || state.nextIteration > state.total) return false;
		const decision: { status?: "wait" | "paused" | "ready" } = {};
		pi.events?.emit("narada:repeat-cycle-settled", { event, ctx, reply: (status: typeof decision.status) => { decision.status = status; } });
		if (decision.status === "wait") {
			cycleWaitingForThreshold = true;
			return true;
		}
		if (cycleWaitingForThreshold && decision.status !== "ready") {
			cycleWaitingForThreshold = false;
			finish(ctx, "context follow-up did not complete", "aborted");
			return true;
		}
		cycleWaitingForThreshold = false;
		return false;
	}

	pi.on("agent_settled", async (event, ctx) => {
		if (interveningRun) { interveningRun = false; return; }
		clearWake();
		// Wait before compaction, stop handling or dispatch, regardless of hook order.
		const dispatch = participantDispatch;
		participantDispatch = undefined;
		if (cycle && state.active && iterationStarted && iterationProducedAssistant && !('aborted' in event && event.aborted)
			&& cycle.completed < state.nextIteration - 1) {
			checkpoint(pi, cycle, state.nextIteration - 1, 'recipient', 'response');
		}
		if (dispatch?.settle) {
			settling = dispatch;
			updateStatus(ctx);
			const runtime = runtimeGeneration, generation = state.generation;
			try {
				await dispatch.settle('aborted' in event && event.aborted === true);
			} catch (error) {
				ctx.ui.notify(`Could not deliver this iteration to participants: ${String(error)}`, 'warning');
			} finally {
				if (settling === dispatch) settling = undefined;
			}
			if (disposed || runtime !== runtimeGeneration || generation !== state.generation) return;
		}
		if (!disposed && queuedCompact !== undefined && ctx.isIdle()) {
			const customInstructions = queuedCompact || undefined;
			queuedCompact = undefined;
			ctx.ui.setStatus('queued-compact', undefined);
			if (!('aborted' in event && event.aborted)) {
				const runtime = runtimeGeneration, generation = state.generation;
				const resume = (error?: Error) => {
					if (disposed || runtime !== runtimeGeneration || generation !== state.generation) return;
					if (error && !skippedCompaction(error) && state.active) finish(ctx, `compaction failed: ${error.message}`, 'failed');
					else void settleRepeat(event, ctx, true);
				};
				if (nothingToCompact(pi, ctx)) {
					ctx.ui.notify('Compaction skipped. The session is too small.', 'info');
					return settleRepeat(event, ctx, true);
				}
				// Do not await compaction inside Pi's settlement handler.
				try {
					ctx.compact({ customInstructions, onComplete: () => resume(), onError: resume });
				} catch (error) {
					ctx.ui.notify(String(error), 'error');
					resume(error instanceof Error ? error : new Error(String(error)));
				}
				return;
			}
		}
		return settleRepeat(event, ctx, false);
	});

	async function afterSettlement(ctx: ExtensionContext): Promise<void> {
		// A later settlement hook can start automatic compaction. It makes Pi busy
		// without emitting another agent_settled when compaction ends.
		const ready = () => gate.ready(ctx, participants.size > 0);
		if (ctx.mode !== 'tui' && ready()) return dispatchNext(ctx);
		const runtime = runtimeGeneration, generation = state.generation;
		clearWake();
		const attempt = () => {
			if (disposed || runtime !== runtimeGeneration || generation !== state.generation || !state.active || cycleWaitingForThreshold) return;
			if (ready()) { clearWake(); void dispatchNext(ctx); return; }
			if (cycle) updateStatus(ctx);
			if (!wake) {
				wake = setTimeout(() => { wake = undefined; attempt(); }, 250);
				wake.unref();
			}
		};
		setImmediate(attempt);
	}

	async function settleRepeat(event: object, ctx: ExtensionContext, compactHandled: boolean) {
		if (disposed || !state.active || compacting) return;
		if (!iterationStarted) {
			if (!holdCycle(event, ctx)) await afterSettlement(ctx);
			return;
		}
		iterationStarted = false;
		const aborted = "aborted" in event && event.aborted === true;
		if (aborted || !iterationProducedAssistant) {
			const notifyOnFinish = consumeFinishNotification();
			state.nextIteration = Math.max(1, state.nextIteration - 1);
			state.active = false;
			persist();
			updateStatus(ctx);
			const reason = aborted ? "The run was aborted." : "The run settled without an assistant result.";
			ctx.ui.notify(`${reason} The iteration was not consumed.`, "warning");
			if (notifyOnFinish) emitWindowsTerminalBell(ctx);
			reportRepeatResult(aborted ? "aborted" : "failed", reason);
			return;
		}
		iterationProducedAssistant = false;
		completeStep(ctx, compactHandled);
		if (state.active && !holdCycle(event, ctx)) await afterSettlement(ctx);
	}

	function completeStep(ctx: ExtensionContext, compactHandled: boolean) {
		if (cycle) {
			updateStatus(ctx);
			if (state.stopRequested) return finish(ctx, 'cancelled');
		}
		if (lastAssistantRequestedStop && !cycle) {
			const reason = lastAssistantStopReason || `agent emitted ${STOP_MARKER}`;
			finish(ctx, reason);
			return;
		}
		compactDue = !compactHandled && compactEvery > 0 && state.nextIteration <= state.total && (state.nextIteration - 1) % compactEvery === 0;
	}

	async function startRepeat(args: string, ctx: ExtensionContext, notifyOnFinish: boolean, commandName: string): Promise<void> {
		if (ctx.hasUI && ctx.mode === 'tui') {
			if (!args.trim()) { await prepareRepeat(ctx, commandName, library); return; }
			const prefix = /^(\d+)(?:\s+([\s\S]+))?$/.exec(args.trim());
			if (prefix && validRepeatCount(Number(prefix[1])) && repeatOptions(prefix[2] ?? '')?.rest === '') {
				await insertRepeat(ctx, `/${commandName} ${args.trim()}`, false);
				return;
			}
		}
		const invocation = parseRepeatInvocation(args);
		if (!invocation) {
			ctx.ui.notify(`Usage: /${commandName} <1-200> [--notify] [--compact-every N] <prompt> | /${commandName} <text containing exactly one integer>`, "warning");
			return;
		}
		const { total, prompt } = invocation;
		if (!validRepeatCount(total)) {
			ctx.ui.notify(`Repeat count must be between 1 and ${MAX_ITERATIONS}.`, "warning");
			return;
		}
		if (state.active && cycle) return ctx.ui.notify('Use /repeat-cancel before replacing the active cycle.', 'warning');
		const generation = supersedeActiveRun(ctx);
		compactEvery = invocation.compactEvery ?? 0;
		shareRepeat = commandName === 'repeat';
		state = { ...emptyState(), active: true, mode: "repeat", prompt, total, notifyOnFinish: notifyOnFinish || !!invocation.notifyOnFinish, generation };
		persist();
		updateStatus(ctx);
		if (ctx.isIdle()) await dispatchNext(ctx);
		else { ctx.ui.notify("Repeat queued. It will start when Pi settles.", "info"); await afterSettlement(ctx); }
	}

	pi.registerCommand("notify-on-agent-end", {
		description: "Toggle the agent-end terminal bell for this Pi process, or set it with on/off",
		handler: async (args, ctx) => {
			const choice = args.trim().toLowerCase();
			if (choice && choice !== "on" && choice !== "off") {
				ctx.ui.notify("Usage: /notify-on-agent-end [on|off] (no argument toggles)", "warning");
				return;
			}
			notifyOnAgentEnd = choice ? choice === "on" : !notifyOnAgentEnd;
			ctx.ui.notify(`Agent-end terminal bell ${notifyOnAgentEnd ? "on" : "off"}.`, "info");
		},
	});

	pi.registerCommand("repeat", {
		description: "Repeat a prompt. Run without arguments to set the count, notification and compaction.",
		getArgumentCompletions: prefix => repeatCompletions(prefix),
		handler: (args, ctx) => startRepeat(args, ctx, false, "repeat"),
	});

	async function launch(ctx: ExtensionContext, plan: Plan, action: 'Start' | 'Resume' | 'Restart', completed: number, yes: boolean) {
		const runtime = runtimeGeneration, generationBefore = state.generation;
		if (!yes && !await preview(ctx, plan, action, completed, state.active)) return;
		if (!plan.recipients) {
			const recipients: (string | null)[] = [];
			for (const [i, prompt] of plan.prompts.entries()) {
				const route = directRoute(prompt);
				if (route && !route.identity) return ctx.ui.notify(`Check the address in prompt ${i + 1}. Cycle not started.`, 'warning');
				if (route && action !== 'Start' && !await ctx.ui.confirm(`Send prompt ${i + 1} to ${route.label}?`,
					'This saved plan has no recipient identity. Confirm the recipient before delivery.')) return;
				recipients.push(route?.identity ?? null);
			}
			if (recipients.some(Boolean)) plan = { ...plan, recipients };
		}
		if (disposed || runtime !== runtimeGeneration || generationBefore !== state.generation)
			return ctx.ui.notify('Cycle not started. The session or active run changed.', 'warning');
		const generation = supersedeActiveRun(ctx);
		cycle = savePlan(pi, plan, completed);
		shareRepeat = true;
		compactEvery = cycle.compactEvery;
		state = { ...emptyState(), active: true, mode: 'repeat', prompt: cycle.prompts[0], total: cycle.total,
			nextIteration: completed + 1, notifyOnFinish: cycle.notify, generation };
		watchCycle(ctx);
		persist();
		updateStatus(ctx);
		if (ctx.isIdle()) await dispatchNext(ctx);
		else { ctx.ui.notify('Cycle queued. It will start when Pi is idle.', 'info'); await afterSettlement(ctx); }
	}

	for (const action of ['Resume', 'Restart'] as const) {
		pi.registerCommand(`repeat-${action.toLowerCase()}`, {
			description: `${action} the last saved cycle. Use --yes to skip review.`,
			handler: async (args, ctx) => {
				if (args.trim() && args.trim() !== '--yes') return ctx.ui.notify('Only --yes is supported.', 'warning');
				const saved = latest(ctx);
				if (!saved) return ctx.ui.notify('No saved cycle on this branch.', 'warning');
				if (action === 'Resume' && (saved.closed || saved.completed >= saved.total || state.active)) return ctx.ui.notify('Resume requires an interrupted cycle and no active run.', 'warning');
				await launch(ctx, saved, action, action === 'Resume' ? saved.completed : 0, args.trim() === '--yes');
			},
		});
	}

	pi.registerCommand("repeat-cycle", {
		description: "Create a prompt sequence or replay recent operator prompts. Use --yes to skip review of recent prompts.",
		getArgumentCompletions: prefix => repeatCompletions(prefix, true),
		handler: async (args, ctx) => {
			if (!args.trim() && ctx.hasUI && ctx.mode === 'tui') {
				const runtime = runtimeGeneration, generation = state.generation;
				let plan: Plan | undefined;
				try { plan = await prepareRepeat(ctx, 'repeat-cycle', library); }
				catch (error) { return ctx.ui.notify(`Cycle not started. Cannot prepare sequence: ${String(error)}`, 'error'); }
				if (!plan) return;
				if (disposed || runtime !== runtimeGeneration || generation !== state.generation)
					return ctx.ui.notify('Cycle not started. The session or active run changed.', 'warning');
				await launch(ctx, plan, 'Start', 0, false);
				return;
			}
			const invocation = parseRepeatCycleInvocation(args);
			if (!invocation) {
				ctx.ui.notify(`Usage: /repeat-cycle <operator-prompts> <cycles> [--notify] [--compact-every N] [--yes] (maximum ${MAX_ITERATIONS} total runs). Example: /repeat-cycle 3 5`, "info");
				return;
			}
			const { count, total } = invocation;
			const prompts = selectPrompts(ctx, recentPrompts, count);
			if (count > prompts.length) {
				ctx.ui.notify(`Only ${prompts.length} verified operator prompts on this branch. Older messages without source information are excluded.`, 'warning');
				return;
			}
			await launch(ctx, { prompts, total, compactEvery: invocation.compactEvery ?? 0, notify: !!invocation.notifyOnFinish }, 'Start', 0, !!invocation.yes);
		},
	});

	pi.registerCommand("repeat-then-notify", {
		description: "Repeat with notification on by default. Run without arguments for options.",
		getArgumentCompletions: prefix => repeatCompletions(prefix, false, true),
		handler: (args, ctx) => startRepeat(args, ctx, true, "repeat-then-notify"),
	});

	pi.registerCommand("traverse-issue-tree", {
		description: "Traverse a research issue tree depth first for N substantive turns",
		handler: async (args, ctx) => {
			const match = args.trim().match(/^(\d+)(?:\s+([\s\S]+))?$/);
			if (!match) {
				ctx.ui.notify("Usage: /traverse-issue-tree <1-200> [root objective]", "warning");
				return;
			}
			if (state.active && cycle) return ctx.ui.notify('Use /repeat-cancel before replacing the active cycle.', 'warning');
			const inboxCursor = state.inboxCursor;
			const generation = supersedeActiveRun(ctx);
			const total = Number(match[1]);
			const suppliedObjective = match[2]?.trim() ?? "";
			if (!Number.isSafeInteger(total) || total < 1 || total > MAX_ITERATIONS) {
				ctx.ui.notify(`Traversal count must be between 1 and ${MAX_ITERATIONS}.`, "warning");
				return;
			}
			const selector = suppliedObjective
				? `Initial leaf: ${suppliedObjective}`
				: "Select the highest-value unresolved research leaf from the active durable programme; exclude meta/status prompts.";
			const prompt = [
				selector,
				"Use binding marici-epistemic-graph through atomic calls: objective-oriented epistemic_graph_issue_tree_resume, then idempotent epistemic_graph_issue_tree_transition. If resume.selected is null and frontier.items is nonempty, work on frontier.items[0] and use transition nodes mode with that node's next version; selected-only mode is invalid when no leaf is selected. Do not spend a turn merely selecting a leaf. Ownership-blocked local mutation is not terminal while an authorized communication or handoff edge exists: create an active handoff successor and send the owner an exact evidence-bearing request. Do not invent a marici-issue-tree binding or ask marici-task-lifecycle for graph tools. Use the stable contract without schema inspection; inspect only after typed contract drift. If unavailable, report graph=unavailable.",
				"Leaf blockers are branch-local; create nonredundant research branches autonomously. Leaf completion never stops the programme. A fresh resume may establish terminal void only when selected is null, the unresolved frontier is empty, no nonredundant successor or valid transition target exists, and local execution plus owner handoff are unavailable or forbidden. In that case, omit the transition call and emit [REPEAT_STOP reason=\"<durable reason>\"] as a standalone final line. Never emit it merely because the turn budget is exhausted.",
				"Do not print schemas, policy, or unchanged state. Give the research result, then exactly: ACTIVE_PATH: <ids>; LEAF_UPDATE: <id> | <status> | <result/blocker> | next=<id> | tree=<tree_id> | version=<next_selected_version> | graph=<event/admitted/unavailable>. A transition response that reports admission without an event id is graph=admitted; do not issue a second resume merely to recover the event id. Keep the update under 600 characters.",
			].join("\n");
			state = {
				...emptyState(),
				active: true,
				mode: "traverse",
				prompt,
				objective: suppliedObjective,
				total,
				inboxCursor,
				generation,
			};
			persist();
			updateStatus(ctx);
			if (ctx.isIdle()) await dispatchNext(ctx);
			else {
				ctx.abort();
				ctx.ui.notify("Previous run aborted; replacement traversal will dispatch when Pi settles.", "info");
			}
		},
	});

	pi.registerCommand("traverse-resume", {
		description: "Resume the latest issue-tree traversal; optionally replace its turn budget",
		handler: async (args, ctx) => {
			const requested = args.trim();
			const total = requested ? Number(requested) : state.total;
			if (!Number.isSafeInteger(total) || total < 1 || total > MAX_ITERATIONS) {
				ctx.ui.notify("Usage: /traverse-resume [1-200]", "warning");
				return;
			}
			if (state.active && cycle) return ctx.ui.notify('Use /repeat-cancel before replacing the active cycle.', 'warning');
			supersedeActiveRun(ctx);
			if (state.mode !== "traverse" || (!state.objective && !state.latestTraversalState)) {
				ctx.ui.notify("No resumable traversal is recorded in this session branch.", "warning");
				return;
			}
			state.active = true;
			state.total = total;
			state.nextIteration = 1;
			state.stopRequested = false;
			state.initialStateEmitted = true;
			state.rehydrateOnNextDispatch = true;
			persist();
			updateStatus(ctx);
			if (ctx.isIdle()) await dispatchNext(ctx);
			else {
				ctx.abort();
				ctx.ui.notify("Previous run aborted; resumed traversal will dispatch when Pi settles.", "info");
			}
		},
	});

	pi.registerCommand("repeat-cancel", {
		description: "Stop the active repeat or traversal after the current turn",
		handler: async (_args, ctx) => {
			if (!state.active) {
				ctx.ui.notify("No repeat or traversal run is active.", "info");
				return;
			}
			state.stopRequested = true;
			persist();
			if (compacting || ctx.isIdle() || (cycle && !iterationStarted && !awaitingAgentStart)) finish(ctx, "cancelled");
			else ctx.ui.notify("Cancellation requested.", "info");
		},
	});

	pi.registerCommand("repeat-status", {
		description: "Show repeat or traversal status",
		handler: async (_args, ctx) => {
			if (!state.active) {
				const saved = latest(ctx);
				if (saved && state.mode !== 'traverse') {
					ctx.ui.notify(saved.closed ? 'Cycle stopped. Use /repeat-restart.' : 'Interrupted cycle. Use /repeat-resume or /repeat-restart.', 'info');
					await preview(ctx, saved, 'Status', saved.completed, false);
					return;
				}
				const resumable = state.mode === "traverse" && (state.objective || state.latestTraversalState);
				ctx.ui.notify(resumable ? `Traversal resumable${state.activeLeaf ? ` at ${state.activeLeaf}` : ""}.` : "No run is active.", "info");
				return;
			}
			if (cycle) { await preview(ctx, cycle, 'Status', cycle.completed, false); return; }
			ctx.ui.notify(
				`${state.mode} active: ${state.nextIteration - 1}/${state.total} dispatched${compactEvery ? `; compact every ${compactEvery}${compacting ? " (compacting)" : ""}` : ""}${state.activeLeaf ? `; leaf ${state.activeLeaf}` : ""}.`,
				"info",
			);
		},
	});
}
