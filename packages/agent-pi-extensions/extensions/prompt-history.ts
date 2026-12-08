import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const visible = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim();

export default function registerPromptHistory(pi: ExtensionAPI) {
	pi.registerCommand("prompt-history", {
		description: "Search past prompts in this branch and insert one into the editor",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const prompts = ctx.sessionManager.getBranch().flatMap(entry => {
				if (entry.type !== "message" || entry.message.role !== "user") return [];
				const content = entry.message.content;
				const text = typeof content === "string" ? content : content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
				return text.trim() ? [text] : [];
			}).reverse();
			if (!prompts.length) return ctx.ui.notify("No sent text prompts in this branch.", "info");
			try {
				const { truncateToWidth, matchesKey, decodeKittyPrintable } = await import(pathToFileURL(createRequire(import.meta.resolve("@earendil-works/pi-coding-agent")).resolve("@earendil-works/pi-tui")).href);
				// Keep the newest occurrence of each exact prompt; preserve its original text.
				const indexed = [...new Set(prompts)].map(text => ({ text, label: visible(text) }));
				let query = args.trim();
				const search = () => indexed.filter(item => item.label.toLowerCase().includes(visible(query).toLowerCase()));
				const choice = await ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
					let matches = search(), index = 0;
					return {
						invalidate() {},
						render(width) {
							const rows = Math.max(1, Math.min(15, (tui.terminal.rows || 16) - 6));
							const start = Math.min(Math.max(0, index - Math.floor(rows / 2)), Math.max(0, matches.length - rows));
							return [truncateToWidth(`Prompt history · Search: ${visible(query)}`, width), "",
								...matches.slice(start, start + rows).map((item, offset) => {
									const active = start + offset === index;
									const label = truncateToWidth(`${active ? "> " : "  "}${item.label}`, width);
									return active ? theme.fg("accent", label) : label;
								}),
								...(!matches.length ? [truncateToWidth("No matching prompts", width)] : []), "",
								truncateToWidth(`${matches.length} matches · Enter: insert · Ctrl+U: clear · Esc: close`, width)];
						},
						handleInput(data) {
							if (keys.matches(data, "tui.select.cancel")) return done(undefined);
							if (keys.matches(data, "tui.select.confirm")) { if (matches[index]) done(matches[index].text); return; }
							if (matches.length && keys.matches(data, "tui.select.up")) index = (index + matches.length - 1) % matches.length;
							else if (matches.length && keys.matches(data, "tui.select.down")) index = (index + 1) % matches.length;
							else {
								if (matchesKey(data, "ctrl+u")) query = "";
								else if (matchesKey(data, "backspace")) query = Array.from(query).slice(0, -1).join("");
								else {
									const text = decodeKittyPrintable?.(data) ?? data;
									if (!text || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)) return;
									query += text;
								}
								matches = search(); index = 0;
							}
							tui.requestRender();
						},
					};
				});
				if (choice === undefined) return;
				const draft = ctx.ui.getEditorText();
				ctx.ui.setEditorText(draft ? `${draft}\n\n${choice}` : choice);
				ctx.ui.notify("Inserted past prompt into the editor.", "info");
			} catch (error) {
				ctx.ui.notify(`Prompt history: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
