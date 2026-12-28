import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CustomEditor, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { classifyRecall } from "./input-recall-policy.js";
import { INDEXED_RESUME_COMMAND, registerIndexedResume } from "./indexed-resume.js";

type UI = ExtensionContext["ui"];
type Provider = Parameters<Parameters<UI["addAutocompleteProvider"]>[0]>[0];
type Editor = ReturnType<NonNullable<Parameters<UI["setEditorComponent"]>[0]>>;
const commandToken = /^\s*\/([\w:-]+)(?=\s|$)/u;
const slashPrefix = /^\s*\/[\w:-]*$/u;
// Pi 1.8's public getCommands excludes interactive built-ins.
const builtinCommands = new Set("settings model tree thinking scoped-models export import share bug copy name session changelog hotkeys fork clone trust login logout new compact resume reload quit".split(" "));
const recallEntry = "narada:repeat-recall-v1";

export function trackSubmissions(editor: Editor, record: (name: string) => void, isFollowUp: (key: string) => boolean = () => false, remember: (text: string) => void = () => {}, isResume?: (key: string) => boolean) {
	const previous = Object.getOwnPropertyDescriptor(editor, "onSubmit");
	let submit = editor.onSubmit;
	let submitting: { text: string; recall: ReturnType<typeof classifyRecall>; recorded: boolean } | undefined;
	const scope = (text: string) => ({ text, recall: classifyRecall({ source: "editor", text }), recorded: false });
	function recordSubmission(current: ReturnType<typeof scope>) {
		if (current.recorded) return;
		current.recorded = true;
		const name = commandToken.exec(current.text)?.[1];
		if (name) record(name);
		if (current.recall.kind === "command") remember(current.recall.text);
	}
	const addToHistory = editor.addToHistory;
	if (addToHistory) {
		editor.addToHistory = text => {
			const current = submitting;
			if (isResume && current?.text.trim() === "/resume" && text === INDEXED_RESUME_COMMAND) return;
			if (current && current.text.trim() === text.trim()) {
				recordSubmission(current);
				if (current.recall.kind === "omit") return;
				if (current.recall.kind === "command") text = current.recall.text;
			}
			addToHistory.call(editor, text);
		};
	}
	// Pi assigns onSubmit after the editor factory returns. Scope the recall
	// policy to the synchronous history write, not to async command execution
	// or history that Pi restores outside this submission.
	const wrapped = (text: string) => {
		const previous = submitting;
		submitting = previous?.text.trim() === text.trim() ? previous : scope(text);
		try {
			recordSubmission(submitting);
			return submit?.call(editor, isResume && text.trim() === "/resume" ? INDEXED_RESUME_COMMAND : text);
		}
		finally { submitting = previous; }
	};
	Object.defineProperty(editor, "onSubmit", {
		configurable: true,
		get: () => submit && wrapped,
		set: (handler: Editor["onSubmit"]) => {
			// Let earlier editor factories install their own submission handlers.
			// Keep recall tracking outside them so it also sees queued input.
			previous?.set?.call(editor, handler);
			submit = previous?.get && previous.set ? previous.get.call(editor) : handler;
		},
	});
	const handleInput = editor.handleInput;
	if (handleInput) {
		editor.handleInput = data => {
			if (isResume?.(data)) { void wrapped("/resume"); return; }
			if (!isFollowUp(data)) return handleInput.call(editor, data);
			if (isResume && (editor.getExpandedText?.() ?? editor.getText()).trim() === "/resume") {
				void wrapped("/resume");
				return;
			}
			const previous = submitting;
			submitting = scope(editor.getExpandedText?.() ?? editor.getText());
			try { return handleInput.call(editor, data); }
			finally { submitting = previous; }
		};
	}
	return editor;
}

export function rankSlashCommands(current: Provider, recent: () => Map<string, number>, hideResumeRoute = false): Provider {
	return {
		triggerCharacters: current.triggerCharacters,
		async getSuggestions(lines, row, col, options) {
			const result = await current.getSuggestions(lines, row, col, options);
			const prefix = lines[row]?.slice(0, col) ?? "";
			if (!result || options.force || !slashPrefix.test(prefix) || result.prefix !== prefix.trimStart()) return result;
			const items = hideResumeRoute ? result.items.filter(item => item.value !== INDEXED_RESUME_COMMAND.slice(1)) : result.items;
			if (!items.length) return null;
			const ranks = recent();
			const rank = (name: string) => ranks.get(name) ?? 0;
			const query = result.prefix.slice(1).toLowerCase();
			const matchClass = (name: string) => {
				const value = name.toLowerCase();
				if (value === query) return 0;
				if (value.startsWith(query)) return 1;
				return value.includes(query) ? 2 : 3;
			};
			return { ...result, items: [...items].sort((a, b) =>
				matchClass(a.value) - matchClass(b.value) || rank(b.value) - rank(a.value)) };
		},
		applyCompletion: (...args) => current.applyCompletion(...args),
		shouldTriggerFileCompletion: (...args) => current.shouldTriggerFileCompletion?.(...args) ?? true,
	};
}

function readRecent(path: string, name?: string): Map<string, number> {
	mkdirSync(dirname(path), { recursive: true });
	const db = new DatabaseSync(path);
	try {
		db.exec("PRAGMA busy_timeout = 100; CREATE TABLE IF NOT EXISTS recent_commands (name TEXT PRIMARY KEY, rank INTEGER NOT NULL)");
		if (name !== undefined) {
			db.exec("BEGIN IMMEDIATE");
			db.prepare("INSERT INTO recent_commands SELECT ?, coalesce(max(rank), 0) + 1 FROM recent_commands WHERE true ON CONFLICT(name) DO UPDATE SET rank = excluded.rank").run(name);
			db.exec("DELETE FROM recent_commands WHERE name IN (SELECT name FROM recent_commands ORDER BY rank DESC LIMIT -1 OFFSET 256); COMMIT");
		}
		return new Map(db.prepare("SELECT name, rank FROM recent_commands ORDER BY rank").all().map(row => [String(row.name), Number(row.rank)]));
	} finally { db.close(); }
}

export default function registerRecentSlashCommands(pi: ExtensionAPI, path = join(getAgentDir(), "recent-slash-commands.sqlite"), indexedResume = false) {
	if (indexedResume) registerIndexedResume(pi);
	let recent = new Map<string, number>();
	let sequence = 0;
	let warned = false;
	pi.registerCommand("repeat-history", {
		description: "Recall an original Repeat command from this branch without running it",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const commands = [...new Set(ctx.sessionManager.getBranch().flatMap(entry => {
				if (entry.type !== "custom" || entry.customType !== recallEntry) return [];
				const text = (entry.data as { text?: unknown } | undefined)?.text;
				return typeof text === "string" && classifyRecall({ source: "editor", text }).kind === "command" ? [text] : [];
			}).reverse())].filter(text => text.toLowerCase().includes(args.trim().toLowerCase()));
			if (!commands.length) return ctx.ui.notify("No recorded Repeat commands match in this branch.", "info");
			const labels = commands.map((text, i) => `${i + 1}. ${text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").slice(0, 150)}`);
			const selected = await ctx.ui.select("Insert original Repeat command", labels);
			const text = selected === undefined ? undefined : commands[labels.indexOf(selected)];
			if (text !== undefined) ctx.ui.setEditorText(text);
		},
	});
	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI || ctx.mode !== "tui" || !ctx.ui.getEditorComponent || !ctx.ui.addAutocompleteProvider) return;
		const refresh = (name?: string) => {
			try {
				recent = readRecent(path, name);
				sequence = [...recent.values()].at(-1) ?? 0;
				warned = false;
			} catch {
				if (name !== undefined) {
					recent.delete(name);
					recent.set(name, ++sequence);
					if (recent.size > 256) recent.delete(recent.keys().next().value!);
				}
				if (!warned) ctx.ui.notify("Could not access saved slash-command rankings. Recent changes may not survive a restart.", "warning");
				warned = true;
			}
		};
		refresh();
		const previous = ctx.ui.getEditorComponent();
		ctx.ui.setEditorComponent((tui, theme, keys) => {
			const editor = previous ? previous(tui, theme, keys) : new CustomEditor(tui, theme, keys);
			return trackSubmissions(editor,
				name => { if (builtinCommands.has(name) || pi.getCommands().some(command => command.name === name)) refresh(name); },
				data => keys.matches(data, "app.message.followUp"),
				text => {
					try { pi.appendEntry(recallEntry, { text }); }
					catch { ctx.ui.notify("Could not save the original Repeat command for recall.", "warning"); }
				},
				indexedResume ? data => keys.matches(data, "app.session.resume") : undefined,
			);
		});
		ctx.ui.addAutocompleteProvider(current => rankSlashCommands(current, () => recent, indexedResume));
	});
}
