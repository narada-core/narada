import { createRequire } from "node:module";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ResumeRow = { path: string; cwd: string; title: string; preview: string; activity: number };
export type ResumeIndex = { state: "ready"; rows: ResumeRow[] } | { state: "missing" | "unreadable"; rows: [] };
export type ResumeView = { all: boolean; query: string; selectedPath?: string };
export const safeResumeText = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").trim();

const sessionLabel = (row: ResumeRow) => {
	const stem = basename(row.path, ".jsonl");
	const id = stem.includes("_") ? stem.slice(stem.lastIndexOf("_") + 1) : stem;
	const title = safeResumeText(row.title) || safeResumeText(row.preview);
	return title || `Session ${new Date(row.activity).toISOString().slice(0, 10)} · ${safeResumeText(id).slice(-8)}`;
};

export async function pickIndexedSession(ctx: ExtensionContext, index: ResumeIndex, view: ResumeView, sameWorkspace: (cwd: string) => boolean) {
	const { truncateToWidth, matchesKey, decodeKittyPrintable } = await import(pathToFileURL(createRequire(import.meta.resolve("@earendil-works/pi-coding-agent")).resolve("@earendil-works/pi-tui")).href);
	return ctx.ui.custom<ResumeRow | undefined>((tui, theme, keys, done) => {
		let rows: ResumeRow[] = [], inScope = 0, cursor = 0;
		function refresh(preserve = false) {
			const scoped = index.rows.filter(row => view.all || sameWorkspace(row.cwd));
			inScope = scoped.length;
			const query = view.query.trim().toLowerCase();
			rows = scoped.filter(row => `${sessionLabel(row)} ${row.preview} ${row.cwd}`.toLowerCase().includes(query));
			cursor = preserve ? Math.max(0, rows.findIndex(row => row.path === view.selectedPath)) : 0;
		}
		refresh(true);
		function status() {
			if (index.state === "unreadable") return ["Session index unreadable.", "Close other Pi windows, move resume-index.sqlite aside, then run /resume-index-add."];
			if (index.state === "missing" || !index.rows.length) return ["No indexed sessions.", "Run /resume-index-add to index older sessions."];
			if (!inScope) return ["No indexed sessions in this workspace.", "Press Tab to see all indexed sessions, or run /resume-index-add."];
			return ["No matches. Edit the search or press Ctrl+U to clear it."];
		}
		return {
			invalidate() {},
			render(width) {
				const clip = (text: string) => truncateToWidth(text, width);
				const slots = Math.max(1, Math.min(10, Math.floor(((tui.terminal?.rows ?? 24) - 8) / 2)));
				const start = Math.min(Math.max(0, cursor - Math.floor(slots / 2)), Math.max(0, rows.length - slots));
				const body = rows.length ? rows.slice(start, start + slots).flatMap((row, offset) => {
					const active = start + offset === cursor;
					const line = clip(`${active ? "> " : "  "}${sessionLabel(row)}`);
					const when = new Date(row.activity).toISOString().slice(0, 16).replace("T", " ");
					return [active ? theme.fg("accent", line) : line, theme.fg("muted", clip(`  ${when} · ${safeResumeText(row.cwd)}`))];
				}) : status().map(clip);
				return [clip(`Resume · ${view.all ? "All indexed sessions" : "This workspace (indexed)"} · ${rows.length}/${inScope}`),
					clip(`Search: ${safeResumeText(view.query)}`), "", ...body, "",
					theme.fg("muted", clip("↑ ↓ select · Tab: switch scope · Enter: open · Esc: close"))];
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (keys.matches(data, "tui.select.confirm")) {
					const row = rows[cursor];
					if (row) { view.selectedPath = row.path; done(row); }
					return;
				}
				if (matchesKey(data, "tab")) { view.all = !view.all; refresh(); }
				else if (keys.matches(data, "tui.select.up")) { if (rows.length) cursor = (cursor + rows.length - 1) % rows.length; }
				else if (keys.matches(data, "tui.select.down")) { if (rows.length) cursor = (cursor + 1) % rows.length; }
				else if (matchesKey(data, "ctrl+u")) { view.query = ""; refresh(); }
				else if (matchesKey(data, "backspace")) { view.query = Array.from(view.query).slice(0, -1).join(""); refresh(); }
				else {
					const text = decodeKittyPrintable?.(data) ?? data;
					if (!text || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)) return;
					view.query = (view.query + text).slice(0, 256);
					refresh();
				}
				tui.requestRender();
			},
		};
	});
}
