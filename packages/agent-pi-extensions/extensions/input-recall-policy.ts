import { parseRepeatCycleInvocation, parseRepeatInvocation, validRepeatCount } from "./repeat-turns.js";

type Input =
	| { source: "editor"; text: string }
	| { source: "queue"; text: string; startConfirmed: boolean }
	| { source: "automatic"; text: string };

type Recall = { kind: "prompt" | "command"; text: string } | { kind: "native" } | { kind: "omit" };

const omitCommands = new Set([
	"snippet", "prompt-history", "on-context-threshold", "after-compaction", "work-queue", "session-bookmarks", "turn-watcher",
	"repeat-history", "repeat-status", "repeat-cancel", "notify-on-agent-end", "traverse-issue-tree", "traverse-resume",
]);

// This policy decides recall only. It does not decide whether to run an input,
// whether it reached the model, or how to rank its command in completion.
export function classifyRecall(input: Input): Recall {
	const { text, source } = input;
	if (source === "automatic" || (source === "queue" && !input.startConfirmed) || !text.trim()) return { kind: "omit" };
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) {
		return trimmed.startsWith("!") ? { kind: "native" } : { kind: "prompt", text };
	}
	const [, name = "", args = ""] = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed) ?? [];
	if (name === "repeat" || name === "repeat-then-notify") {
		const invocation = parseRepeatInvocation(args);
		return invocation && validRepeatCount(invocation.total) ? { kind: "command", text } : { kind: "omit" };
	}
	if (name === "repeat-cycle") {
		return parseRepeatCycleInvocation(args) ? { kind: "command", text } : { kind: "omit" };
	}
	return { kind: omitCommands.has(name) ? "omit" : "native" };
}
