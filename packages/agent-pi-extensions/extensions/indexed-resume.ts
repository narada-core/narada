import { existsSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pickIndexedSession, safeResumeText, type ResumeIndex, type ResumeRow as Row, type ResumeView } from "./resume-picker.js";

export const INDEXED_RESUME_COMMAND = "/narada-resume-indexed";

const schema = "CREATE TABLE IF NOT EXISTS sessions_v1 (path TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT NOT NULL, preview TEXT NOT NULL, activity INTEGER NOT NULL)";
const titleSchema = "CREATE TABLE IF NOT EXISTS session_titles_v1 (path TEXT PRIMARY KEY, title TEXT NOT NULL)";
const textLimit = 160;
const workspaceKey = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

export function readResumeIndex(path: string): ResumeIndex {
	// Open the index only. Never enumerate or read session logs on this path.
	try { statSync(path); }
	catch (error) { return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable", rows: [] }; }
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(path, { readOnly: true });
		const hasTitles = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_titles_v1'").get();
		const query = hasTitles
			? "SELECT s.path, s.cwd, coalesce(t.title,s.title) AS title, s.preview, s.activity FROM sessions_v1 s LEFT JOIN session_titles_v1 t ON t.path=s.path ORDER BY s.activity DESC, s.path"
			: "SELECT path, cwd, title, preview, activity FROM sessions_v1 ORDER BY activity DESC, path";
		const rows = db.prepare(query).all().flatMap(row => {
			const { path, cwd, title, preview, activity } = row;
			return typeof path === "string" && isAbsolute(path) && path.endsWith(".jsonl") &&
				typeof cwd === "string" && isAbsolute(cwd) && typeof title === "string" && typeof preview === "string" &&
				typeof activity === "number" && Number.isFinite(activity) && Math.abs(activity) <= 8.64e15 ? [{ path, cwd, title, preview, activity }] : [];
		});
		return { state: "ready", rows };
	} catch { return { state: "unreadable", rows: [] }; }
	finally { db?.close(); }
}

function writeIndex(path: string, rows: Row[], mode: "observe" | "title" | "repair") {
	if (!rows.length) return;
	const db = new DatabaseSync(path);
	try {
		db.exec(`PRAGMA busy_timeout = 200; BEGIN IMMEDIATE; ${schema}; ${titleSchema}`);
		const stmt = db.prepare(`INSERT INTO sessions_v1 VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) ${mode === "repair" ? "DO NOTHING" : `DO UPDATE SET cwd=excluded.cwd,
			title=CASE WHEN sessions_v1.title='' THEN excluded.title ELSE sessions_v1.title END,
			preview=CASE WHEN sessions_v1.preview='' THEN excluded.preview ELSE sessions_v1.preview END,
			activity=max(sessions_v1.activity, excluded.activity)`}`);
		const rename = mode === "title" ? db.prepare("INSERT INTO session_titles_v1 VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET title=excluded.title") : undefined;
		for (const row of rows) {
			stmt.run(row.path, row.cwd, row.title, row.preview, row.activity);
			rename?.run(row.path, row.title);
		}
		db.exec("COMMIT");
	} finally { db.close(); }
}

const listDirectory = (dir: string) => readdir(dir, { withFileTypes: true }).catch(error => {
	if (error.code === "ENOENT") return [];
	throw error;
});

async function scanHeaders(root: string, custom: string | undefined, signal: AbortSignal, progress: (count: number) => void): Promise<Row[]> {
	const entries = await listDirectory(root);
	const dirs = entries.filter(entry => entry.isDirectory()).map(entry => join(root, entry.name));
	if (custom) dirs.push(resolve(custom));
	const distinct = new Map(dirs.map(dir => [workspaceKey(dir), dir]));
	const rows: Row[] = [];
	let count = 0;
	for (const dir of distinct.values()) {
		signal.throwIfAborted();
		for (const entry of await listDirectory(dir)) {
			signal.throwIfAborted();
			if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
			progress(++count);
			const path = join(dir, entry.name);
			try {
				const file = await open(path, "r");
				try {
					const buffer = Buffer.alloc(16 * 1024);
					const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
					const newline = buffer.subarray(0, bytesRead).indexOf(10);
					if (newline < 0) continue;
					const header = JSON.parse(buffer.toString("utf8", 0, newline));
					if (header?.type !== "session" || typeof header.cwd !== "string" || !isAbsolute(header.cwd)) continue;
					rows.push({ path, cwd: header.cwd, title: "", preview: "", activity: Math.trunc((await stat(path)).mtimeMs) });
				} finally { await file.close(); }
			} catch (error) {
				if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	}
	signal.throwIfAborted();
	return rows;
}

function forgetMissingSession(indexPath: string, sessionPath: string) {
	const db = new DatabaseSync(indexPath);
	try {
		db.exec(`PRAGMA busy_timeout = 200; BEGIN IMMEDIATE; ${titleSchema}`);
		try { statSync(sessionPath); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			db.prepare("DELETE FROM sessions_v1 WHERE path=?").run(sessionPath);
			db.prepare("DELETE FROM session_titles_v1 WHERE path=?").run(sessionPath);
		}
		db.exec("COMMIT");
	} finally { db.close(); }
}

export function registerIndexedResume(pi: ExtensionAPI, path = join(getAgentDir(), "resume-index.sqlite")) {
	let preview = "";
	let warned = false;
	const update = (ctx: import("@earendil-works/pi-coding-agent").ExtensionContext, activity: number, rename?: { name?: string }) => {
		const sessionPath = ctx.sessionManager.getSessionFile();
		if (!sessionPath || !existsSync(sessionPath)) return;
		try {
			const title = safeResumeText((rename ? rename.name : ctx.sessionManager.getSessionName()) ?? "").slice(0, textLimit);
			writeIndex(path, [{ path: sessionPath, cwd: ctx.sessionManager.getCwd(), title, preview, activity }], rename ? "title" : "observe");
			warned = false;
		} catch {
			if (!warned && ctx.hasUI) ctx.ui.notify("The resume index could not be updated. The picker will not scan session logs.", "warning");
			warned = true;
		}
	};
	pi.on("session_start", (_, ctx) => { preview = ""; update(ctx, 0); });
	pi.on("session_info_changed", (event, ctx) => update(ctx, 0, event));
	pi.on("message_end", ({ message }) => {
		if (message.role !== "user" || preview) return;
		const text = typeof message.content === "string" ? message.content : message.content.find(block => block.type === "text")?.text;
		preview = safeResumeText(text?.slice(0, textLimit) ?? "");
	});
	pi.on("agent_settled", (_, ctx) => update(ctx, Date.now()));
	pi.registerCommand("resume-index-add", {
		description: "Index older sessions using bounded header reads",
		handler: async (_, ctx) => {
			if (!ctx.hasUI) return;
			const abort = new AbortController();
			let checked = 0;
			try {
				const manager = ctx.sessionManager as typeof ctx.sessionManager & { getCustomSessionDir?(): string | undefined };
				const custom = manager.getCustomSessionDir?.();
				const rows = await ctx.ui.custom<Row[] | undefined>((tui, _theme, keys, done) => {
					let cancelled = false;
					void scanHeaders(join(dirname(path), "sessions"), custom, abort.signal, n => { checked = n; tui.requestRender(); }).then(rows => {
						if (!cancelled) done(rows);
					}, error => {
						if (!cancelled) { ctx.ui.notify(`Indexing stopped: ${String(error)}`, "warning"); done(undefined); }
					});
					return {
						invalidate() {}, render: width => [`Session headers checked: ${checked} · Esc: cancel`.slice(0, width)],
						handleInput(data) { if (keys.matches(data, "tui.select.cancel")) { cancelled = true; abort.abort(); done(undefined); } },
					};
				});
				if (!rows) return;
				writeIndex(path, rows, "repair");
				ctx.ui.notify(`Checked ${checked} session headers. ${rows.length} readable. Existing index records were kept.`, "info");
			} catch {
				ctx.ui.notify("Cannot update the session index. If it is unreadable, close other Pi windows and move resume-index.sqlite aside before retrying.", "warning");
			} finally { abort.abort(); }
		},
	});
	pi.registerCommand(INDEXED_RESUME_COMMAND.slice(1), {
		description: "Open the indexed session picker without scanning session logs",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const index = readResumeIndex(path);
			const view: ResumeView = { all: false, query: args.trim().slice(0, 256) };
			const cwd = workspaceKey(ctx.cwd);
			while (true) {
				const selected = await pickIndexedSession(ctx, index, view, folder => workspaceKey(folder) === cwd);
				if (!selected) return;
				try { statSync(selected.path); }
				catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") {
						if (index.state === "ready") index.rows = index.rows.filter(row => row.path !== selected.path);
						try { forgetMissingSession(path, selected.path); } catch { /* The picker can still omit it for this visit. */ }
						ctx.ui.notify("That session log no longer exists.", "warning");
					} else ctx.ui.notify(`Cannot access session: ${String(error)}`, "warning");
					continue;
				}
				try { if (!(await ctx.switchSession(selected.path)).cancelled) return; }
				catch (error) { ctx.ui.notify(`Cannot open session: ${String(error)}`, "warning"); }
			}
		},
	});
}
