import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const help = [
	"/after-compaction <instructions> — Add instructions to chat and model context after each successful compaction.",
	"/after-compaction on [instructions] — Enable, optionally replacing the saved instructions.",
	"/after-compaction status — Show whether enabled and the saved instructions.",
	"/after-compaction off — Pause without forgetting the instructions.",
].join("\n");

export default function (pi: ExtensionAPI) {
	let pending: { text: string } | undefined;
	let enabled = false;
	const entryType = "after-compaction-settings";
	const save = () => pi.appendEntry(entryType, { text: pending?.text, enabled });
	pi.on("session_start", (_event, ctx) => {
		pending = undefined;
		enabled = false;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== entryType) continue;
			const data = entry.data as { text?: unknown; enabled?: unknown } | undefined;
			pending = typeof data?.text === "string" && data.text.trim() ? { text: data.text } : undefined;
			enabled = !!pending && data?.enabled === true;
		}
		if (!pending) {
			try {
				const data = JSON.parse(readFileSync(join(getAgentDir(), "after-compaction-default.json"), "utf8"));
				if (typeof data?.text !== "string" || !data.text.trim()) throw new Error("Expected nonempty default text");
				pending = { text: data.text };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") ctx.ui.notify(`After-compaction default: ${String(error)}`, "warning");
			}
		}
	});
	pi.on("session_compact", () => {
		if (!enabled || !pending) return;
		pi.sendMessage({
			customType: "after-compaction-instructions",
			content: `Post-compaction instructions:
${pending.text}`,
			display: true,
		}, { triggerTurn: false });
	});
	pi.registerCommand("after-compaction", {
		description: "Add instructions after each successful compaction until turned off. Run without arguments for help.",
		handler: async (args, ctx) => {
			const text = args.trim();
			if (!text || text === "status") {
				const status = pending ? `${!enabled ? "Off (saved)" : "On; waiting for compaction"}\n\nCurrent text:\n${pending.text}` : "Off; no instructions saved.";
				ctx.ui.notify(!text ? `${status}\n\n${help}` : status, "info");
			}
			else if (text === "off") {
				enabled = false;
				save();
				ctx.ui.notify("Post-compaction instructions paused.", "info");
			} else {
				if (text !== "on") pending = { text: text.replace(/^on\s+/, "") };
				if (!pending) {
					ctx.ui.notify("No instructions saved. Use /after-compaction on <instructions>.", "warning");
					return;
				}
				enabled = true;
				save();
				ctx.ui.notify("After-compaction is on for this session. After each successful compaction, these instructions will appear in chat and be included in model context. No separate turn will start.", "info");
			}
		},
	});
}
