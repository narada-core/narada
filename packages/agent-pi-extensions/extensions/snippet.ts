import { mkdir, open, readFile, writeFile, rename, rm } from "node:fs/promises";
import { loadSnippets, type Snippet } from "./snippet-store.js";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const verbs = ["help", "list", "insert", "add", "edit", "rename", "clone", "delete"];
const validName = (name: string) => !!name.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name);

function parseArgs(text: string): { text: string; quoted: boolean }[] {
	const tokens: { text: string; quoted: boolean }[] = [];
	const pattern = /(?:"(?:[^"\\]|\\.)*"|[^\s"]+)(?=\s|$)/uy;
	let rest = text.trimStart();
	while (rest) {
		pattern.lastIndex = 0;
		const match = pattern.exec(rest);
		if (!match) throw new Error("Use double quotes around names with spaces.");
		const token = match[0];
		const quoted = token.startsWith('"');
		tokens.push({ text: quoted ? JSON.parse(token) : token, quoted });
		rest = rest.slice(token.length).trimStart();
	}
	return tokens;
}
const help = `Usage: /snippet <name> or /snippet insert <name> — insert without sending
/snippet list — pick a snippet to insert, edit, or rename
/snippet add <name> — create in a multiline editor
/snippet edit <name> — edit in a multiline editor
/snippet rename <old> <new> — rename without changing the text
/snippet clone <name> <new> — create a copy
/snippet delete <name> — delete after confirmation
Names are case-sensitive. Use double quotes for names with spaces, e.g. /snippet insert "Research question".`;

function footer(width: number, empty: boolean): string[] {
	const lines: string[] = [];
	let line = "";
	for (const hint of [...(empty ? [] : ["Enter: insert", "Ctrl+P: preview", "Ctrl+E: edit", "Ctrl+R: rename", "Ctrl+L: clone", "Ctrl+D: delete"]), "Ctrl+I: add", "F1: help", "Esc: close"]) {
		if (line && line.length + hint.length + 3 > width) {
			lines.push(line);
			line = "";
		}
		line = line ? `${line}   ${hint}` : hint.slice(0, width);
	}
	if (line) lines.push(line);
	return lines;
}

export function registerSnippets(pi: ExtensionAPI, path: string) {
	async function update(change: (latest: Map<string, Snippet>) => void) {
		await mkdir(dirname(path), { recursive: true });
		const lockPath = `${path}.lock`;
		const lock = await open(lockPath, "wx").catch((error) => {
			if (error.code === "EEXIST") throw new Error(`Snippet store is locked. Retry, or remove ${lockPath} if no writer is active.`);
			throw error;
		});
		const temp = `${path}.${randomUUID()}.tmp`;
		try {
			const latest = loadSnippets(path);
			change(latest);
			await writeFile(temp, JSON.stringify({ version: 2, snippets: Object.fromEntries(latest) }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
			await rename(temp, path);
		} finally {
			await rm(temp, { force: true }).catch(() => {});
			await lock.close();
			await rm(lockPath);
		}
	}

	pi.registerCommand("snippet", {
		description: "Browse and manage reusable multiline prompts. Press F1 in the list for help.",
		handler: async (args, ctx) => {
			let tokens;
			try { tokens = parseArgs(args); }
			catch { ctx.ui.notify("Invalid arguments. Use double quotes around names with spaces.", "warning"); return; }
			const [first, ...rest] = tokens;
			if (first && !first.quoted && first.text === "help" && !rest.length) {
				ctx.ui.notify(help, "info");
				return;
			}
			const explicit = first && !first.quoted && verbs.includes(first.text);
			let action = !first ? "list" : explicit ? first.text : "insert";
			const names = (explicit ? rest : tokens).map(token => token.text);
			if (action === "help" || names.length !== (action === "list" ? 0 : action === "rename" || action === "clone" ? 2 : 1)) {
				ctx.ui.notify(help, "warning");
				return;
			}
			if (!ctx.hasUI) return;
			const browsing = action === "list";
			let selected = "", row = 0, query = "", stay = false;
			const run = async () => {
			stay = false;
			try {
				const records = loadSnippets(path);
				const snippets = new Map([...records].map(([name, record]) => [name, record.text]));
				let name = names[0]!;
				if (browsing) {
					const { matchesKey, truncateToWidth, wrapTextWithAnsi } = await import(pathToFileURL(createRequire(import.meta.resolve("@earendil-works/pi-coding-agent")).resolve("@earendil-works/pi-tui")).href);
					let sorted = [...snippets.keys()].sort().filter(n => n.toLowerCase().includes(query.toLowerCase()));
					const choice = await ctx.ui.custom<{ name: string; action: "edit" | "insert" | "rename" | "clone" | "add" | "delete" | "preview" } | undefined>((tui, theme, keys, done) => {
						let index = sorted.includes(selected) ? sorted.indexOf(selected) : Math.min(row, Math.max(0, sorted.length - 1));
						let panel: "preview" | "help" | undefined, offset = 0, maxOffset = 0;
						return {
							invalidate() {},
							render(width) {
								if (panel) {
									const text = panel === "help" ? help : snippets.get(sorted[index]!)!;
									const lines = wrapTextWithAnsi(text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " "), Math.max(1, width));
									maxOffset = Math.max(0, lines.length - 9);
									offset = Math.min(offset, maxOffset);
									return [truncateToWidth(panel === "help" ? "Snippet help" : sorted[index]!, width), "", ...lines.slice(offset, offset + 9), "", truncateToWidth("↑ ↓ scroll   Enter / Esc: back", width), ""];
								}
								const start = Math.min(Math.max(0, index - 4), Math.max(0, sorted.length - 9));
								return [
									truncateToWidth(query ? `Filter: ${query}` : snippets.size ? "Select a snippet (↑ ↓ · type to filter)" : "Select a snippet", width),
									"",
									...(!sorted.length ? [(query ? "No matches" : "No saved snippets").slice(0, width)] : []),
									...sorted.slice(start, start + 9).map((item, row) => {
										const active = start + row === index;
										const label = truncateToWidth(`${active ? "> " : "  "}${item.replace(/[\x00-\x1f\x7f-\x9f]/g, "?")}`, width);
										return active ? theme.fg("accent", label) : label;
									}),
									"",
									...footer(width, !sorted.length).map((line) => theme.fg("muted", line)),
									"",
								];
							},
							handleInput(data) {
								if (panel) {
									if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm") || matchesKey(data, "f1")) panel = undefined;
									else if (keys.matches(data, "tui.select.up")) offset = Math.max(0, offset - 1);
									else if (keys.matches(data, "tui.select.down")) offset = Math.min(maxOffset, offset + 1);
									tui.requestRender();
									return;
								}
								if (matchesKey(data, "f1")) { panel = "help"; offset = 0; tui.requestRender(); return; }
								if (matchesKey(data, "ctrl+i") || matchesKey(data, "tab")) return done({ name: sorted[index] ?? "", action: "add" });
								if (keys.matches(data, "tui.select.cancel")) return done(undefined);
								if (matchesKey(data, "backspace") || /^[\p{L}\p{N}_-]+$/u.test(data)) {
									query = matchesKey(data, "backspace") ? Array.from(query).slice(0, -1).join("") : query + data;
									sorted = [...snippets.keys()].sort().filter(n => n.toLowerCase().includes(query.toLowerCase()));
									index = 0;
									tui.requestRender();
									return;
								}
								if (!sorted.length) return;
								if (matchesKey(data, "ctrl+p")) { panel = "preview"; offset = 0; tui.requestRender(); return; }
								for (const [key, action] of [["ctrl+l", "clone"], ["ctrl+d", "delete"], ["ctrl+r", "rename"], ["ctrl+e", "edit"]] as const) {
									if (matchesKey(data, key)) return done({ name: sorted[index]!, action });
								}
								if (keys.matches(data, "tui.select.confirm")) return done({ name: sorted[index]!, action: "insert" });
								if (keys.matches(data, "tui.select.up")) index = (index + sorted.length - 1) % sorted.length;
								else if (keys.matches(data, "tui.select.down")) index = (index + 1) % sorted.length;
								else return;
								tui.requestRender();
							},
						};
					});
					if (!choice) return;
					if (choice.action === "preview") return;
					({ name, action } = choice);
					selected = name;
					row = Math.max(0, sorted.indexOf(name));
					stay = action !== "insert";
					if (action === "add") {
						const entered = await ctx.ui.input("New snippet name");
						if (entered === undefined) return;
						name = entered.trim();
					}
				}
				const previous = snippets.get(name);
				if (action !== "add" && previous === undefined) throw new Error(`No snippet named "${name}". Use /snippet list to see exact names.`);
				if (action === "insert") {
					const draft = ctx.ui.getEditorText();
					ctx.ui.setEditorText(draft ? `${draft}\n\n${previous}` : previous!);
					// Pi's setEditorText updates the buffer but does not request a TUI repaint.
					ctx.ui.notify(`Inserted snippet "${name}" into the editor.`, "info");
					return;
				}
				let destination = name;
				if (action === "rename" || action === "clone") {
					const entered = browsing ? await ctx.ui.input(`${action === "clone" ? "Clone" : "Rename"} snippet "${name}"`, action === "clone" ? `${name}-copy` : name) : names[1];
					if (entered === undefined) return;
					destination = entered.trim();
					if (action === "rename" && destination === name) return;
				}
				if ((action === "add" || action === "rename" || action === "clone") && !validName(destination)) throw new Error(`Invalid name: "${destination}".`);
				if ((action === "add" || action === "rename" || action === "clone") && snippets.has(destination)) throw new Error(`Snippet already exists: "${destination}".`);
				let text = previous;
				if (action === "delete") {
					const raw = await readFile(join(dirname(path), "context-threshold.json"), "utf8").catch(error => {
						if (error.code === "ENOENT") return "{}";
						throw error;
					});
					const settings = JSON.parse(raw);
					const users = Object.entries(settings.triggers ?? {}).filter(([, trigger]) => (trigger as { snippetId?: string })?.snippetId === records.get(name)?.id).map(([key]) => key);
					if (!await ctx.ui.confirm("Delete snippet?", users.length ? `${name}\nLinked triggers will not run: ${users.join(", ")}` : name)) return;
				} else if (action !== "rename" && action !== "clone") {
					text = await ctx.ui.editor(`${action === "add" ? "Create" : "Edit"} snippet "${name}" — enter the prompt text`, previous);
					if (text === undefined) return;
					if (!text.trim()) throw new Error("Snippet text cannot be empty.");
				}
				await update((latest) => {
					const current = latest.get(name);
					if (current?.text !== previous || current?.id !== records.get(name)?.id || ((action === "rename" || action === "clone") && latest.has(destination))) throw new Error("Snippet changed while the command was open; retry.");
					if (action === "delete" || action === "rename") latest.delete(name);
					if (action !== "delete") latest.set(destination, { id: action === "clone" ? randomUUID() : current?.id ?? randomUUID(), text: text! });
				});
				if (browsing) {
					selected = action === "delete" ? "" : destination;
					if (selected && !selected.toLowerCase().includes(query.toLowerCase())) query = "";
					return;
				}
				ctx.ui.notify(action === "rename" || action === "clone" ? `${action === "clone" ? "Cloned" : "Renamed"} "${name}" to "${destination}".` : `${action === "delete" ? "Deleted" : "Saved"} snippet "${name}".`, "info");
			} catch (error) {
				ctx.ui.notify(`Snippet: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
			};
			do { await run(); } while (stay);
		},
	});
}

export default function (pi: ExtensionAPI) {
	registerSnippets(pi, join(getAgentDir(), "prompt-snippets.json"));
}
