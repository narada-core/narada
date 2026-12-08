import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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
		if (typeof text !== "string" || !/^Turn duration: \d+(?::\d{2}){1,2}(?: · Tokens: [\d,]+ uncached in \/ [\d,]+ cached in \/ [\d,]+ out)?$/u.test(text)) return undefined;
		return {
			invalidate() {},
			render(width) {
				const lines: string[] = [];
				if (width > 0) for (let start = 0; start < text.length; start += width) lines.push(theme.fg("muted", text.slice(start, start + width)));
				return lines;
			},
		};
	});
	let timer: ReturnType<typeof setInterval> | undefined;
	let render: ((finished: boolean) => void) | undefined;
	let clear: (() => void) | undefined;
	let tokens: { input: number; cached: number; output: number } | undefined;
	const formatTokens = new Intl.NumberFormat("en-US");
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
		render = finished => {
			const elapsed = formatTurnDuration(performance.now() - started);
			const usage = tokens ? ` · Tokens: ${formatTokens.format(tokens.input)} uncached in / ${formatTokens.format(tokens.cached)} cached in / ${formatTokens.format(tokens.output)} out` : "";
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
		if (!usage) return;
		const { input, output, cacheRead, cacheWrite } = usage;
		if (![input, output, cacheRead, cacheWrite].every(count => Number.isSafeInteger(count) && count >= 0)) return;
		// Cache writes are new input; cache reads are reused input.
		const uncached = input + cacheWrite;
		if (uncached === 0 && cacheRead === 0 && output === 0 && (message.stopReason === "aborted" || message.stopReason === "error")) return;
		tokens ??= { input: 0, cached: 0, output: 0 };
		tokens.input += uncached;
		tokens.cached += cacheRead;
		tokens.output += output;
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
