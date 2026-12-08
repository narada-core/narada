import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

export type Snippet = { id: string; text: string };

export function loadSnippets(path: string): Map<string, Snippet> {
	let raw: string;
	try { raw = readFileSync(path, "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map(); throw error; }
	const data = JSON.parse(raw);
	const records = data?.version === 2 ? data.snippets : data;
	if (!records || typeof records !== "object" || Array.isArray(records)) throw new Error("Invalid snippet store.");
	const result = new Map<string, Snippet>();
	const ids = new Set<string>();
	for (const [name, value] of Object.entries(records)) {
		const record = data.version === 2 ? value as Snippet : {
			id: `legacy-${createHash("sha256").update(name).digest("hex")}`, text: value,
		};
		if (!record || typeof record.text !== "string" || typeof record.id !== "string" || !record.id || ids.has(record.id)) throw new Error("Invalid snippet record.");
		ids.add(record.id);
		result.set(name, record as Snippet);
	}
	return result;
}
