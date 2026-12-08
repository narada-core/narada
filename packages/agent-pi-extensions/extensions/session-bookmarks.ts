import { createRequire } from "node:module";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const clean = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").trim();
const schema = "CREATE TABLE IF NOT EXISTS bookmarks (id TEXT PRIMARY KEY, path TEXT NOT NULL, cwd TEXT NOT NULL, label TEXT NOT NULL)";
const help = ["Type to filter by bookmark label or workspace.", "Enter: resume · Ctrl+P: details", "Ctrl+I: bookmark current session · Ctrl+R: rename bookmark", "Ctrl+D: remove bookmark · F1: help · Esc: close", "Renaming or removing a bookmark does not change the session log."].join("\n");
type Bookmark = { id: string; path: string; cwd: string; label: string };
type Choice = { action: "add" } | { action: "resume" | "rename" | "remove"; bookmark: Bookmark };

function picker(ctx: ExtensionContext, bookmarks: Bookmark[], state: { query: string; id?: string; row: number }, helpers: Awaited<ReturnType<typeof tuiHelpers>>) {
	const { matchesKey, decodeKittyPrintable, truncateToWidth, wrapTextWithAnsi } = helpers;
	return ctx.ui.custom<Choice | undefined>((tui, theme, keys, done) => {
		const filtered = () => bookmarks.filter(row => `${row.label} ${row.cwd}`.toLowerCase().includes(state.query.toLowerCase()));
		let rows = filtered();
		let index = rows.findIndex(row => row.id === state.id);
		if (index < 0) index = Math.min(state.row, Math.max(0, rows.length - 1));
		let panel: "help" | "details" | undefined, offset = 0, maxOffset = 0;
		const select = (action: "resume" | "rename" | "remove") => {
			const bookmark = rows[index];
			if (bookmark) { state.id = bookmark.id; state.row = index; done({ action, bookmark }); }
		};
		return {
			invalidate() {},
			render(width) {
				const clip = (text: string) => truncateToWidth(text, width);
				const divider = theme.fg("muted", "─".repeat(Math.max(0, Math.floor(width))));
				const height = Math.max(1, Math.min(9, (tui.terminal?.rows ?? 20) - 10));
				if (panel) {
					const item = rows[index];
					const detail = panel === "help" ? help : `Label: ${clean(item!.label)}\nWorkspace: ${clean(item!.cwd)}\nSession log: ${clean(item!.path)}`;
					const lines = wrapTextWithAnsi(detail, Math.max(1, width));
					maxOffset = Math.max(0, lines.length - height);
					offset = Math.min(offset, maxOffset);
					return [divider, clip(panel === "help" ? "Session bookmarks help" : "Bookmark details"), "", ...lines.slice(offset, offset + height), "", clip("↑ ↓ scroll · Enter / Esc: back"), divider];
				}
				const start = Math.min(Math.max(0, index - Math.floor(height / 2)), Math.max(0, rows.length - height));
				const hints = rows.length ? ["Enter: resume", "Ctrl+P: details", "Ctrl+R: rename", "Ctrl+D: remove"] : [];
				hints.push("Ctrl+I: add current", "F1: help", "Esc: close");
				return [divider, clip(state.query ? `Filter: ${state.query}` : "Session bookmarks (↑ ↓ · type to filter)"), "",
					...rows.slice(start, start + height).map((row, i) => {
						const active = start + i === index;
						const label = clip(`${active ? "> " : "  "}${clean(row.label)} · ${clean(row.cwd)}`);
						return active ? theme.fg("accent", label) : label;
					}), ...(!rows.length ? [clip(state.query ? "No matches" : "No session bookmarks")] : []), "",
					...wrapTextWithAnsi(hints.join(" · "), Math.max(1, width)).map((line: string) => theme.fg("muted", line)), divider];
			},
			handleInput(data) {
				const enter = keys.matches(data, "tui.select.confirm"), esc = keys.matches(data, "tui.select.cancel");
				const up = keys.matches(data, "tui.select.up"), down = keys.matches(data, "tui.select.down");
				if (panel) {
					if (enter || esc || matchesKey(data, "f1")) panel = undefined;
					else if (up || down) offset = Math.min(maxOffset, Math.max(0, offset + (up ? -1 : 1)));
				} else if (esc) return done(undefined);
				else if (enter) return select("resume");
				else if (matchesKey(data, "f1")) { panel = "help"; offset = 0; }
				else if (matchesKey(data, "ctrl+i") || matchesKey(data, "tab")) return done({ action: "add" });
				else if (matchesKey(data, "ctrl+r")) return select("rename");
				else if (matchesKey(data, "ctrl+d")) return select("remove");
				else if (matchesKey(data, "ctrl+p")) { if (rows[index]) { panel = "details"; offset = 0; } }
				else if (up || down) { if (rows.length) index = (index + (up ? -1 : 1) + rows.length) % rows.length; }
				else {
					const input = decodeKittyPrintable?.(data) ?? data;
					if (matchesKey(data, "backspace")) state.query = Array.from(state.query).slice(0, -1).join("");
					else if (input && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(input)) state.query = (state.query + input).slice(0, 256);
					else return;
					rows = filtered(); index = 0;
				}
				tui.requestRender();
			},
		};
	});
}

const tuiHelpers = () => import(pathToFileURL(createRequire(import.meta.resolve("@earendil-works/pi-coding-agent")).resolve("@earendil-works/pi-tui")).href);

export default function registerSessionBookmarks(pi: ExtensionAPI, path = join(getAgentDir(), "session-bookmarks.sqlite")) {
	function list(): Bookmark[] {
		if (!existsSync(path)) return [];
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return db.prepare("SELECT id, path, cwd, label FROM bookmarks ORDER BY label COLLATE NOCASE, cwd, id").all().filter(row =>
				typeof row.id === "string" && typeof row.label === "string" && typeof row.cwd === "string" && typeof row.path === "string" && isAbsolute(row.path) && row.path.endsWith(".jsonl")) as Bookmark[];
		} finally { db.close(); }
	}
	function write(sql: string, ...args: string[]) {
		mkdirSync(dirname(path), { recursive: true });
		const db = new DatabaseSync(path);
		try { db.exec(`PRAGMA busy_timeout=200; ${schema}`); return db.prepare(sql).run(...args); }
		finally { db.close(); }
	}
	function current(ctx: ExtensionContext) {
		const file = ctx.sessionManager.getSessionFile();
		if (!file || !existsSync(file)) throw new Error("This session has no saved log yet.");
		const absolute = resolve(file);
		return { path: absolute, id: process.platform === "win32" ? absolute.toLowerCase() : absolute, cwd: ctx.sessionManager.getCwd(), label: ctx.sessionManager.getSessionName() || basename(file, ".jsonl") };
	}
	function label(text: string) {
		const value = text.trim();
		if (!value || value.length > 160 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) throw new Error("Enter a bookmark label of 1–160 characters without line breaks or control characters.");
		return value;
	}
	function add(row: Bookmark, name: string) {
		write("INSERT INTO bookmarks VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET label=excluded.label", row.id, row.path, row.cwd, label(name));
	}
	function report(ctx: ExtensionContext, error: unknown) {
		ctx.ui.notify(`Session bookmarks: ${error instanceof Error ? error.message : String(error)}`, "warning");
	}
	pi.registerCommand("session-bookmarks", {
		description: "Browse, resume, rename, or remove bookmarked sessions",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const state: { query: string; id?: string; row: number } = { query: args.trim().slice(0, 256), row: 0 };
			let helpers;
			try { helpers = await tuiHelpers(); } catch (error) { report(ctx, error); return; }
			while (true) {
				let choice: Choice | undefined;
				try { choice = await picker(ctx, list(), state, helpers); }
				catch (error) { report(ctx, error); return; }
				if (!choice) return;
				try {
					if (choice.action === "add") {
						const row = current(ctx);
						const name = await ctx.ui.input("Bookmark label", list().find(item => item.id === row.id)?.label ?? clean(row.label).slice(0, 160));
						if (name !== undefined) { add(row, name); state.id = row.id; state.query = ""; }
						continue;
					}
					const row = choice.bookmark;
					if (choice.action === "rename") {
						const edited = await ctx.ui.input("Rename bookmark", row.label);
						if (edited !== undefined) {
							if (!write("UPDATE bookmarks SET label=? WHERE id=? AND label=?", label(edited), row.id, row.label).changes) throw new Error("Bookmark changed in another window. Try again.");
							if (!`${edited} ${row.cwd}`.toLowerCase().includes(state.query.toLowerCase())) state.query = "";
						}
					} else if (choice.action === "remove") {
						if (await ctx.ui.confirm("Remove bookmark?", `${row.label}\nThe session log will not be deleted.`)) {
							if (!write("DELETE FROM bookmarks WHERE id=? AND label=?", row.id, row.label).changes) throw new Error("Bookmark changed in another window. Try again.");
						}
					} else {
						try { statSync(row.path); }
						catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("The bookmarked session log is missing. Use Ctrl+D to remove its bookmark."); throw error; }
						if (!(await ctx.switchSession(row.path)).cancelled) return;
					}
				} catch (error) { report(ctx, error); }
			}
		},
	});
}
