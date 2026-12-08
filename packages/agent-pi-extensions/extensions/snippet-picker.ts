import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Snippet } from "./snippet-store.js";

const clean = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");

export async function pickSnippet(ctx: ExtensionContext, snippets: Map<string, Snippet>) {
	if (!snippets.size) { ctx.ui.notify("No saved snippets. Create one with /snippet.", "info"); return; }
	const { matchesKey, decodeKittyPrintable, truncateToWidth, wrapTextWithAnsi } = await import(pathToFileURL(createRequire(import.meta.resolve("@earendil-works/pi-coding-agent")).resolve("@earendil-works/pi-tui")).href);
	const titles = [...snippets.keys()].sort();
	return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		let query = "", matches = titles, index = 0, preview = false, offset = 0, maxOffset = 0;
		return {
			invalidate() {},
			render(width) {
				const clip = (s: string) => truncateToWidth(s, width);
				const rows = Math.max(1, Math.min(10, (tui.terminal?.rows ?? 16) - 5));
				if (preview) {
					const title = matches[index]!;
					const lines = wrapTextWithAnsi(snippets.get(title)!.text.split("\n").map(clean).join("\n"), Math.max(1, width));
					maxOffset = Math.max(0, lines.length - rows);
					offset = Math.min(offset, maxOffset);
					return [clip(clean(title)), "", ...lines.slice(offset, offset + rows), "", clip("↑ ↓: scroll · Esc / Enter: back")];
				}
				const start = Math.min(Math.max(0, index - Math.floor(rows / 2)), Math.max(0, matches.length - rows));
				return [clip(`Link snippet · Search: ${query}`), "", ...matches.slice(start, start + rows).map((title, row) => {
					const active = start + row === index;
					const label = clip(`${active ? "> " : "  "}${clean(title)}`);
					return active ? theme.fg("accent", label) : label;
				}), ...(!matches.length ? [clip("No matching titles")] : []), "", clip("Enter: link · Ctrl+P: preview · Esc: back")];
			},
			handleInput(data) {
				const up = keys.matches(data, "tui.select.up"), down = keys.matches(data, "tui.select.down");
				const enter = keys.matches(data, "tui.select.confirm"), esc = keys.matches(data, "tui.select.cancel");
				if (preview) {
					if (enter || esc) preview = false;
					else if (up || down) offset = Math.min(maxOffset, Math.max(0, offset + (up ? -1 : 1)));
				} else if (esc) return done(undefined);
				else if (enter) { if (matches[index] !== undefined) done(snippets.get(matches[index]!)!.id); return; }
				else if (matchesKey(data, "ctrl+p")) { if (matches.length) { preview = true; offset = 0; } }
				else if (up || down) { if (matches.length) index = (index + (up ? -1 : 1) + matches.length) % matches.length; }
				else {
					const text = decodeKittyPrintable?.(data) ?? data;
					if (matchesKey(data, "backspace")) query = Array.from(query).slice(0, -1).join("");
					else if (text && clean(text) === text) query += text;
					else return;
					matches = titles.filter(title => title.toLowerCase().includes(query.toLowerCase()));
					index = 0;
				}
				tui.requestRender();
			},
		};
	});
}
