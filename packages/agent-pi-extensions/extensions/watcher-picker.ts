import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isWatcherActive, rules, type Outcome, type Watcher } from "./watcher-registry.js";

export type PickerState = { query: string; id?: string; row: number };
export type Choice = { action: "add" } | { action: "toggle" | "edit" | "rename" | "remove"; watcher: Watcher };
const hints = "Enter: toggle for this session · Ctrl+E: settings · Ctrl+I: add · Ctrl+R: rename · Ctrl+D: remove · Ctrl+P: details · F1: help · Esc: close";
const help = "Type to filter by name, state, mode, or model. Use ↑ and ↓ to select a watcher. Enter changes only this session. Settings, names, and removal affect the watcher in all sessions. New watchers are inactive. Removal does not delete transcripts. Ctrl+P shows the latest outcome and any reason a note did not appear.";

export const loadWatcherTui = () => import(pathToFileURL(createRequire(import.meta.resolve("@earendil-works/pi-coding-agent")).resolve("@earendil-works/pi-tui")).href);

export function pickWatcher(ctx: ExtensionContext, watchers: Watcher[], sessionId: string, state: PickerState, tuiHelpers: Awaited<ReturnType<typeof loadWatcherTui>>, outcomes: Map<string, Outcome>) {
	const { matchesKey, decodeKittyPrintable, truncateToWidth, visibleWidth, wrapTextWithAnsi } = tuiHelpers;
	return ctx.ui.custom<Choice | undefined>((tui, theme, keys, done) => {
		const status = (row: Watcher) => isWatcherActive(row, sessionId) ? "Active" : "Inactive";
		const route = (row: Watcher) => row.reviewer ? `${row.reviewer.provider}/${row.reviewer.model}` : "—";
		const filtered = () => {
			const query = state.query.toLowerCase();
			return watchers.filter(row => query === "active" || query === "inactive" ? status(row).toLowerCase() === query
				: `${row.name} ${status(row)} ${row.mode} ${route(row)} ${rules[row.rule]}`.toLowerCase().includes(query));
		};
		let rows = filtered();
		let index = rows.findIndex(row => row.id === state.id);
		if (index < 0) index = Math.min(state.row, Math.max(0, rows.length - 1));
		let panel: "help" | "details" | undefined;
		const remember = () => { state.id = rows[index]?.id; state.row = index; };
		const select = (action: "toggle" | "edit" | "rename" | "remove") => {
			const watcher = rows[index];
			if (watcher) { remember(); done({ action, watcher }); }
		};
		return {
			invalidate() {},
			render(width) {
				if (width <= 0) return [];
				const clip = (text: string) => truncateToWidth(text, width);
				const divider = theme.fg("muted", "─".repeat(width));
				if (panel) {
					const row = rows[index];
					const last = row && outcomes.get(row.id);
					const quote = last?.quote?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
					const text = panel === "help" ? help : `Rule: ${rules[row.rule]}\nReviewer: ${route(row)}\nLatest review: ${last?.state ?? "none"}${last?.reason ? ` · ${last.reason}` : ""}${last?.turnId ? `\nSource reply: ${last.turnId}` : ""}${quote ? `\nEvidence: ${quote}` : ""}`;
					return [divider, clip(`Turn watchers · ${panel}`), "", ...text.split("\n").flatMap(line => wrapTextWithAnsi(line, width)), "", clip("Enter / Esc: back"), divider];
				}
				const nameWidth = Math.max(14, Math.min(24, Math.floor(width * 0.22)));
				const cell = (text: string, size: number) => {
					const short = truncateToWidth(text, size);
					return short + " ".repeat(Math.max(0, size - visibleWidth(short)));
				};
				const table = (name: string, state: string, rule: string, mode: string, last: string, model: string) => width >= 90
					? `${cell(name, nameWidth)}  ${cell(state, 8)}  ${cell(rule, 17)}  ${cell(mode, 8)}  ${cell(last, 9)}  ${model}`
					: width >= 46 ? `${cell(name, nameWidth)}  ${cell(state, 8)}  ${cell(mode, 8)}  ${cell(last, 9)}  ${model}` : `${state} · ${name} · ${last}`;
				const height = Math.max(1, Math.min(12, (tui.terminal?.rows ?? 20) - 10));
				const start = Math.min(Math.max(0, index - Math.floor(height / 2)), Math.max(0, rows.length - height));
				return [divider, clip(state.query ? `Turn watchers · Filter: ${state.query}` : "Turn watchers · current session · type to filter"),
					theme.fg("muted", clip(`  ${table("Watcher", "Status", "Rule", "Mode", "Last review", "Reviewer")}`)),
					...rows.slice(start, start + height).map((row, at) => {
						const selected = start + at === index;
						const line = clip(`${selected ? "> " : "  "}${table(row.name, status(row), rules[row.rule], row.mode, outcomes.get(row.id)?.state ?? "—", route(row))}`);
						return selected ? theme.fg("accent", line) : line;
					}), ...(!rows.length ? [clip(state.query ? "No matches" : "No watchers. Press Ctrl+I to add one.")] : []), "",
					...wrapTextWithAnsi(hints, width).map((line: string) => theme.fg("muted", line)), divider];
			},
			handleInput(data) {
				const enter = keys.matches(data, "tui.select.confirm"), esc = keys.matches(data, "tui.select.cancel");
				const up = keys.matches(data, "tui.select.up"), down = keys.matches(data, "tui.select.down");
				if (matchesKey(data, "f1")) panel = panel === "help" ? undefined : "help";
				else if (panel) { if (enter || esc) panel = undefined; }
				else if (esc) return done(undefined);
				else if (enter) return select("toggle");
				else if (matchesKey(data, "ctrl+i") || matchesKey(data, "tab")) { remember(); return done({ action: "add" }); }
				else if (matchesKey(data, "ctrl+p")) { if (rows[index]) panel = "details"; }
				else if (matchesKey(data, "ctrl+e")) return select("edit");
				else if (matchesKey(data, "ctrl+r")) return select("rename");
				else if (matchesKey(data, "ctrl+d")) return select("remove");
				else if (up || down) { if (rows.length) index = (index + (up ? -1 : 1) + rows.length) % rows.length; }
				else {
					const input = decodeKittyPrintable?.(data) ?? data;
					if (matchesKey(data, "backspace")) state.query = Array.from(state.query).slice(0, -1).join("");
					else if (input && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(input)) state.query = (state.query + input).slice(0, 256);
					else return;
					rows = filtered(); index = 0;
				}
				tui.requestRender();
			},
		};
	});
}
