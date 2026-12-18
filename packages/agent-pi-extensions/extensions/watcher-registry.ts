import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ReviewerLink } from "./watcher-session.js";

export const defaultWatcherId = "push-evidence";
export const maxWatchers = 32;
export const maxActiveWatchers = 8;
export const rules = { "push-evidence": "Git push evidence", "open-issue": "Unanswered item" } as const;
export type Rule = keyof typeof rules;
export type Reviewer = { provider: string; model: string };
export type Mode = "one-off" | "parallel";
export type Watcher = { id: string; name: string; rule: Rule; reviewer?: Reviewer; mode: Mode; sessions: Record<string, boolean> };
export type Outcome = { turnId?: string; state: "pending" | "pass" | "flag" | "unknown" | "cancelled" | "skipped"; reason?: string; quote?: string; link?: ReviewerLink; route?: Reviewer; generation?: number };

export function watcherName(text: string): string {
	const name = text.trim();
	if (!name || name.length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) throw new Error("Enter a name of 1–80 characters with no control characters.");
	return name;
}

function route(value: unknown): Reviewer | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { provider, model } = value as Record<string, unknown>;
	return typeof provider === "string" && provider.trim() && typeof model === "string" && model.trim() &&
		!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(provider + model) ? { provider, model } : undefined;
}

function mode(value: unknown): Mode {
	if (value === undefined || value === "one-off" || value === "parallel") return value ?? "one-off";
	throw new Error("Invalid watcher mode.");
}

function legacy(path: string): Watcher[] {
	let value;
	try { value = JSON.parse(readFileSync(path, "utf8")); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	if (value === undefined || (value && typeof value.enabled === "boolean" && value.version === undefined)) {
		return [{ id: defaultWatcherId, name: rules["push-evidence"], rule: "push-evidence", reviewer: route(value), mode: mode(value?.mode), sessions: {} }];
	}
	if (value?.version !== 2 || !Array.isArray(value.watchers) || value.watchers.length > maxWatchers) throw new Error("Invalid legacy turn-watcher.json.");
	const ids = new Set<string>();
	return value.watchers.map((row: Watcher) => {
		if (!row || typeof row.id !== "string" || !/^[\w-]{1,80}$/u.test(row.id) || ids.has(row.id) ||
			typeof row.name !== "string" || !row.sessions || typeof row.sessions !== "object" || Array.isArray(row.sessions) ||
			Object.values(row.sessions).some(value => typeof value !== "boolean")) throw new Error("Invalid legacy watcher row.");
		ids.add(row.id);
		return { id: row.id, name: watcherName(row.name), rule: "push-evidence", reviewer: route(row.reviewer), mode: mode(row.mode), sessions: row.sessions };
	});
}

const schema = `CREATE TABLE IF NOT EXISTS watcher_meta (key TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS watchers (id TEXT PRIMARY KEY, position INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS watcher_outcomes (session TEXT NOT NULL, watcher TEXT NOT NULL, turn TEXT NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(session, watcher, turn));
CREATE INDEX IF NOT EXISTS watcher_outcome_order ON watcher_outcomes(session, watcher, updated DESC);
CREATE TABLE IF NOT EXISTS watcher_generation (session TEXT NOT NULL, watcher TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY(session, watcher));`;

function open(path: string): DatabaseSync {
	mkdirSync(dirname(path), { recursive: true });
	const db = new DatabaseSync(join(dirname(path), "turn-watchers.sqlite"));
	try {
		db.exec(`PRAGMA busy_timeout=1500; ${schema}`);
		if (!db.prepare("SELECT 1 FROM watcher_meta WHERE key='initialized'").get()) transaction(db, () => {
			if (db.prepare("SELECT 1 FROM watcher_meta WHERE key='initialized'").get()) return;
			writeRows(db, legacy(path));
			db.exec("INSERT INTO watcher_meta VALUES ('initialized')");
		});
		return db;
	} catch (error) { db.close(); throw error; }
}

function transaction<T>(db: DatabaseSync, fn: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try { const value = fn(); db.exec("COMMIT"); return value; }
	catch (error) { db.exec("ROLLBACK"); throw error; }
}

function writeRows(db: DatabaseSync, rows: Watcher[]) {
	db.exec("DELETE FROM watchers");
	const put = db.prepare("INSERT INTO watchers VALUES (?, ?, ?)");
	rows.forEach((row, index) => put.run(row.id, index, JSON.stringify(row)));
}

function readRows(db: DatabaseSync) {
	return db.prepare("SELECT data FROM watchers ORDER BY position").all().map(row => JSON.parse(String(row.data)) as Watcher);
}

export function loadWatchers(path: string): Watcher[] {
	const db = open(path);
	try { return readRows(db); } finally { db.close(); }
}

export function changeWatchers(path: string, change: (rows: Watcher[]) => Watcher[]) {
	const db = open(path);
	try { transaction(db, () => writeRows(db, change(readRows(db)))); } finally { db.close(); }
}

export function isWatcherActive(watcher: Watcher, sessionId: string): boolean {
	return Object.hasOwn(watcher.sessions, sessionId) && watcher.sessions[sessionId] === true;
}

export function generation(path: string, session: string, watcher: string, reset = false): number {
	const db = open(path);
	try {
		if (reset) return Number(db.prepare("INSERT INTO watcher_generation VALUES (?, ?, 1) ON CONFLICT(session, watcher) DO UPDATE SET value=value+1 RETURNING value").get(session, watcher)?.value);
		return Number(db.prepare("SELECT value FROM watcher_generation WHERE session=? AND watcher=?").get(session, watcher)?.value ?? 0);
	} finally { db.close(); }
}

export function outcomes(path: string, session: string): Map<string, Outcome> {
	const db = open(path);
	try {
		const result = new Map<string, Outcome>();
		for (const row of db.prepare(`SELECT watcher, turn, data, updated FROM (
			SELECT watcher, turn, data, updated, ROW_NUMBER() OVER (PARTITION BY watcher ORDER BY updated DESC, rowid DESC) n
			FROM watcher_outcomes WHERE session=?) WHERE n=1`).iterate(session)) {
			const outcome = JSON.parse(String(row.data)) as Outcome;
			result.set(String(row.watcher), { turnId: String(row.turn), ...(outcome.state === "pending" && Date.now() - Number(row.updated) > 70_000 ? { state: "unknown", reason: "Review interrupted" } : outcome) });
		}
		return result;
	} finally { db.close(); }
}

export function claimReview(path: string, session: string, watcher: string, turn: string, outcome: Outcome): boolean {
	const db = open(path);
	try {
		return db.prepare("INSERT OR IGNORE INTO watcher_outcomes VALUES (?, ?, ?, ?, ?)").run(session, watcher, turn, Date.now(), JSON.stringify(outcome)).changes === 1;
	} finally { db.close(); }
}

export function recordOutcome(path: string, session: string, watcher: string, turn: string, outcome: Outcome) {
	const db = open(path);
	try {
		db.prepare("INSERT INTO watcher_outcomes VALUES (?, ?, ?, ?, ?) ON CONFLICT(session, watcher, turn) DO UPDATE SET updated=excluded.updated,data=excluded.data")
			.run(session, watcher, turn, Date.now(), JSON.stringify(outcome));
	} finally { db.close(); }
}

export function checkpoints(path: string, session: string, watcher: string): Map<string, Outcome> {
	const db = open(path);
	try {
		const result = new Map<string, Outcome>();
		for (const row of db.prepare("SELECT turn,data FROM watcher_outcomes WHERE session=? AND watcher=? AND json_extract(data, '$.link') IS NOT NULL").iterate(session, watcher)) {
			result.set(String(row.turn), JSON.parse(String(row.data)) as Outcome);
		}
		return result;
	} finally { db.close(); }
}
