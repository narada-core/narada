import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { addCounts, emptyCounts, tokenText, measured, turnDisplay, type Counts } from './token-usage.js';

export function formatTurnDuration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const pad = (value: number) => String(value).padStart(2, "0");
	const minutes = Math.floor(seconds / 60);
	return minutes < 60
		? `${minutes}:${pad(seconds % 60)}`
		: `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(seconds % 60)}`;
}

export default function registerTurnDuration(pi: ExtensionAPI) {
	const entryType = "narada:turn-duration-v1";
	pi.registerEntryRenderer<{ text: string }>(entryType, (entry, _options, theme) => {
		const text = entry.data?.text;
		if (typeof text !== "string" || !/^Turn duration: \d+(?::\d{2}){1,2}(?: · Tokens: (?:unknown|[\d,]+ uncached in \/ [\d,]+ cached in \/ [\d,]+ out(?: \(partial\))?))?$/u.test(text)) return undefined;
		return turnDisplay([text], theme);
	});
	let timer: ReturnType<typeof setInterval> | undefined;
	let render: ((finished: boolean) => void) | undefined;
	let clear: (() => void) | undefined;
	let tokens: Counts | undefined;
	let incomplete = false;
	function stop() {
		clearInterval(timer);
		timer = undefined;
		render = undefined;
		clear?.();
		clear = undefined;
	}
	pi.on("agent_start", (_, ctx) => {
		if (!ctx.hasUI || ctx.mode !== "tui" || timer !== undefined) return;
		const started = performance.now();
		tokens = undefined;
		incomplete = false;
		render = finished => {
			const elapsed = formatTurnDuration(performance.now() - started);
			const usage = tokens ? ` · ${tokenText(tokens)}${incomplete ? ' (partial)' : ''}` : incomplete ? ' · Tokens: unknown' : '';
			if (!finished) {
				ctx.ui.setWorkingMessage(`Working · Turn elapsed: ${elapsed}${usage}`);
				return;
			}
			ctx.ui.setWorkingMessage();
			pi.appendEntry(entryType, { text: `Turn duration: ${elapsed}${usage}` });
		};
		clear = () => ctx.ui.setWorkingMessage();
		timer = setInterval(() => render?.(false), 1000);
		timer.unref();
		render(false);
	});
	pi.on("message_end", ({ message }) => {
		if (!render || message.role !== "assistant") return;
		const usage = message.usage;
		if (measured(usage)) addCounts(tokens ??= emptyCounts(), usage);
		else incomplete = true;
		render(false);
	});
	pi.on("agent_settled", () => {
		clearInterval(timer);
		timer = undefined;
		render?.(true);
		render = undefined;
	});
	pi.on("session_shutdown", stop);
	pi.on("session_start", stop);
}
