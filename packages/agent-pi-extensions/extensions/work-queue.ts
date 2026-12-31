import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DispatchOwner, WorkQueue, type Dispatch, type QueueOutcome } from "./queue-core.js";
import { readiness } from './readiness-client.js';
import { parseRepeatInvocation } from "./repeat-turns.js";

const repeatPattern = /^\/(repeat|repeat-then-notify) (.+)$/s;

export function classifyQueueText(text: string) {
	if (!text.trim()) throw new Error("Enter a prompt or a repeat command first.");
	if (text.trimStart().startsWith("!")) throw new Error("Shell commands cannot be queued.");
	if (!text.trimStart().startsWith("/")) return "prompt" as const;
	const match = repeatPattern.exec(text);
	const repeat = match && parseRepeatInvocation(match[2]!);
	if (!repeat || !Number.isSafeInteger(repeat.total) || repeat.total < 1 || repeat.total > 200) {
		throw new Error("Use /repeat or /repeat-then-notify with a valid repeat count (1–200).");
	}
	return "repeat" as const;
}

// Opt-in: use only in a profile where this queue and its Repeat handler own automatic sends.
export default function registerWorkQueue(pi: ExtensionAPI) {
	const gate = readiness(pi, 'Work queue');
	let retry: NodeJS.Timeout | undefined;
	const owner = new DispatchOwner();
	let ctx: ExtensionContext | undefined;
	let closed = false;
	let scheduled = false;
	let pending: {
		match: (text: string) => boolean;
		observeStart: () => void;
		awaitContinuation: () => void;
		repeatPrompt?: string;
		started: boolean;
		outcome?: string;
		confirm: () => boolean;
		finish: (outcome: QueueOutcome) => void;
	} | undefined;

	const dispatch: Dispatch = (item, attempt) => new Promise(resolve => {
		if (!ctx?.isIdle() || ctx.hasPendingMessages()) return resolve({ status: "rejected", reason: "Pi is busy." });
		const repeat = item.kind === "repeat" ? parseRepeatInvocation(repeatPattern.exec(item.text)![2]!)! : null;
		let timer: ReturnType<typeof setTimeout>;
		const awaitStart = () => {
			clearTimeout(timer);
			timer = setTimeout(() => finish({ status: "unconfirmed", reason: "Pi did not confirm the start. Do not retry this send." }), 5000);
		};
		let iteration = 1;
		const finish = (outcome: QueueOutcome) => {
			clearTimeout(timer);
			pending = undefined;
			resolve(outcome);
		};
		pending = {
			match: repeat ? text => text.startsWith(`${repeat.prompt}\n\nIteration ${iteration} of ${repeat.total}.`) : text => text === item.text,
			repeatPrompt: repeat?.prompt,
			started: false,
			confirm: attempt.confirmStart,
			observeStart: () => { clearTimeout(timer); iteration++; },
			awaitContinuation: awaitStart,
			finish,
		};
		awaitStart();
		try {
			if (repeat) {
				// Pi 1.7 supports this option; package typecheck still uses earlier declarations.
				const options = { expandPromptTemplates: true, deliverAs: undefined };
				pi.sendUserMessage(item.text, options);
			}
			else {
				const release = gate.reserve(ctx);
				if (!release) return finish({ status: 'rejected', reason: 'Pi is busy.' });
				try { pi.sendUserMessage(item.text); } catch (error) { release(); throw error; }
			}
		} catch (error) { finish({ status: "unconfirmed", reason: String(error) }); }
	});
	const queue = new WorkQueue(classifyQueueText, { dispatch, owner });

	function show() {
		const blocked = queue.blocked?.outcome;
		ctx?.ui.setStatus("work-queue", blocked ? `Queue paused: ${blocked.reason}` : queue.items.length ? `Queue: ${queue.items.length} · ${queue.phase ?? "waiting"}` : undefined);
	}
	function pump() {
		show();
		if (closed || scheduled || !queue.canDispatch) return;
		scheduled = true;
		setImmediate(async () => {
			scheduled = false;
			clearTimeout(retry);
			if (closed || !ctx || !queue.canDispatch) return gate.cancel();
			if (!gate.ready(ctx)) {
				retry = setTimeout(pump, 250);
				retry.unref();
				return;
			}
			const running = queue.runNext();
			show();
			const result = await running;
			if (closed) return;
			show();
			if (result && result.status !== "finished") ctx?.ui.notify(`Queue paused: ${result.reason}`, "warning");
			if (result?.status === "finished") pump();
		});
	}
	pi.on("before_agent_start", (event) => {
		if (!pending) return;
		if (!("prompt" in event) || typeof event.prompt !== "string" || !pending.match(event.prompt)) {
			pending.finish({ status: "unconfirmed", reason: "Another run started before the queue item was confirmed." });
			return;
		}
		pending.observeStart();
		if (!pending.started) pending.started = pending.confirm();
		show();
	});
	const onBeforeSettle = pi.on.bind(pi) as unknown as (event: "agent_before_settle", handler: (event: { outcome: string }) => void) => unknown;
	onBeforeSettle("agent_before_settle", event => { if (pending?.started) pending.outcome = event.outcome; });
	pi.on("agent_settled", (event, current) => {
		ctx = current;
		const attempt = pending;
		if (attempt?.started && !attempt.repeatPrompt) {
			const aborted = "aborted" in event && event.aborted === true;
			attempt.finish(aborted ? { status: "aborted", reason: "Pi stopped the run." }
				: attempt.outcome === "completed" ? { status: "finished" }
				: { status: attempt.outcome === "error" ? "failed" : "unconfirmed", reason: "Pi did not confirm a successful run." });
		} else if (attempt?.started) attempt.awaitContinuation();
		pump();
	});
	pi.events.on("narada:repeat-result", (data: unknown) => {
		const result = data as { prompt?: string; status?: string; reason?: string } | undefined;
		if (!pending?.started || !pending.repeatPrompt || result?.prompt !== pending.repeatPrompt) return;
		pending.finish(result.status === "finished" ? { status: "finished" } : {
			status: result.status === "failed" ? "failed" : "aborted",
			reason: result.reason ?? "Repeat did not finish.",
		});
	});
	pi.on("session_start", (event, current) => {
		ctx = current;
		// Reload cannot cancel an earlier send. Require a fresh Pi process to reopen this queue.
		if ("reason" in event && event.reason === "reload") { closed = true; queue.dispose(); }
	});
	function close() { closed = true; clearTimeout(retry); gate.cancel(); queue.dispose(); }
	pi.on("session_shutdown", close);
	pi.on("session_tree", () => { close(); show(); });
	pi.registerShortcut("ctrl+alt+q", { description: "Add draft to work queue", handler: current => {
		ctx = current;
		try {
			queue.add(current.ui.getEditorText());
			current.ui.setEditorText("");
			pump();
		} catch (error) { current.ui.notify(String(error), "warning"); }
	} });
	pi.registerCommand("work-queue", { description: "Show the experimental work queue; use skip or retry for a known failure", handler: async (args, current) => {
		ctx = current;
		const action = args.trim();
		if (action === "skip" || action === "retry") {
			if (!queue.resolveBlocked(action)) current.ui.notify("No known failure to resolve. An unconfirmed send cannot be skipped or retried.", "warning");
			pump();
			return;
		}
		if (closed) { current.ui.notify("Queue closed for this session. Restart Pi to reopen it.", "warning"); return; }
		const done = queue.beginEdit();
		try {
			const items = queue.items;
			if (!items.length) { current.ui.notify("The queue is empty.", "info"); return; }
			const choices = items.map((item, i) => `${i + 1}. ${item.text.split("\n")[0]}`);
			const selected = await current.ui.select(queue.blocked ? `Queue paused: ${queue.blocked.outcome.reason}` : "Work queue", choices);
			const item = selected === undefined ? undefined : items[choices.indexOf(selected)];
			if (!item || item === queue.active || item.id === queue.blocked?.itemId) return;
			const choice = await current.ui.select("Pending item", ["Edit", "Remove"]);
			if (choice === "Remove") queue.remove(item);
			if (choice === "Edit") {
				const text = await current.ui.editor("Edit queued item", item.text);
				if (text !== undefined) queue.edit(item, text);
			}
		} catch (error) { current.ui.notify(String(error), "warning"); }
		finally { done(); pump(); }
	} });
}
