import { readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { readiness } from './readiness-client.js';
import { loadSnippets } from "./snippet-store.js";
import { pickSnippet } from "./snippet-picker.js";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const tuiHelpers = () => import(pathToFileURL(createRequire(import.meta.resolve("@earendil-works/pi-coding-agent")).resolve("@earendil-works/pi-tui")).href) as Promise<{
	matchesKey(data: string, key: string): boolean;
	wrapTextWithAnsi(text: string, width: number): string[];
}>;

const defaultPrompt = "summarize understanding gain in this context window in new ledger entry, recording delta understanding from the previous such ledger entry";
type Trigger = { id?: string; percent: number; prompt: string; snippetId?: string; mode: "every" | "once" | "window"; enabled: boolean };
const help = "/on-context-threshold list | check | status [name] | add <name> [every|once] <percent> [prompt] | edit <name> [every|once] <percent> [prompt] | on [name] | off [name] | rename <name> <new-name> | clone <name> <new-name> | delete <name>";
const valid = (t: Trigger) => t && Number.isFinite(t.percent) && t.percent > 0 && t.percent <= 100 && ["every", "once", "window"].includes(t.mode) && typeof t.prompt === "string" && (t.snippetId === undefined ? !!t.prompt.trim() : typeof t.snippetId === "string" && !!t.snippetId) && typeof t.enabled === "boolean";
const units = (percent: number) => Math.round(percent * 1_000_000);
const triggerId = (name: string, t: Trigger) => t.id ?? createHash("sha256").update(JSON.stringify([name, t.mode, t.percent, t.prompt])).digest("hex");
const nameValid = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name);

export default function (
	pi: ExtensionAPI,
	path = join(getAgentDir(), "context-threshold.json"),
	allowAutomaticDispatch: () => boolean = () => true,
) {
	const snippetsPath = join(dirname(path), "prompt-snippets.json");
	const snippetsById = () => {
		try {
			return { records: new Map([...loadSnippets(snippetsPath)].map(([title, snippet]) => [snippet.id, { title, text: snippet.text }])) };
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
	};
	const warnedLinks = new Set<string>();
	const steps = new Map<string, number>();
	const progressType = "context-threshold-progress-v1";
	const saveProgress = () => pi.appendEntry?.(progressType, Object.fromEntries(steps));
	const snapshots = new WeakMap<Map<string, Trigger>, string | undefined>();
	function readStore() {
		try { return readFileSync(path, "utf8"); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return undefined; }
	}
	function load(): Map<string, Trigger> {
		const raw = readStore();
		const remember = (map: Map<string, Trigger>) => { snapshots.set(map, raw); return map; };
		if (raw === undefined) return remember(new Map());
		{
			const data = JSON.parse(raw);
			if (valid(data)) return remember(new Map([["default", data]]));
			if (!data || data.version !== 2 || !data.triggers || typeof data.triggers !== "object" || Array.isArray(data.triggers)) throw new Error("Invalid trigger store");
			const entries = Object.entries(data.triggers) as [string, Trigger][];
			if (!entries.every(([name, t]) => nameValid(name) && valid(t))) throw new Error("Invalid saved trigger");
			return remember(new Map(entries));
		}
	}
	function save(triggers: Map<string, Trigger>) {
		const temp = `${path}.${randomUUID()}.tmp`;
		const lock = new DatabaseSync(`${path}.lock.sqlite`);
		try {
			lock.exec("BEGIN IMMEDIATE");
			if (readStore() !== snapshots.get(triggers)) throw new Error("Trigger settings changed in another Pi instance; retry.");
			writeFileSync(temp, JSON.stringify({ version: 2, triggers: Object.fromEntries(triggers) }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
			renameSync(temp, path);
		} finally {
			try { rmSync(temp, { force: true }); } finally { lock.close(); }
		}
	}
	const deliveryType = "context-threshold-follow-up";
	let delivery: { token: string; claims: Map<string, DatabaseSync>; advanced: Map<string, number> } | undefined;
	const consumed = new Map<string, DatabaseSync>();
	let progressDirty = false;
	let paused = false;
	let endedMessages: import("@earendil-works/pi-coding-agent").AgentEndEvent["messages"] = [];
	function pause(ctx: ExtensionContext, reason: string) {
		abandon();
		paused = true;
		ctx.ui.notify(`Context triggers paused: ${reason} Use /on-context-threshold check to resume.`, "warning");
	}
	function release(claims: Map<string, DatabaseSync>) {
		for (const lock of claims.values()) lock.close();
		claims.clear();
	}
	function abandon() {
		if (delivery) release(delivery.claims);
		delivery = undefined;
	}
	function claim(id: string) {
		const key = createHash("sha256").update(id).digest("hex");
		const db = new DatabaseSync(`${path}.claim-${key}.sqlite`);
		try { db.exec("BEGIN IMMEDIATE"); return db; }
		catch (error) {
			db.close();
			if ((error as { errcode?: number }).errcode === 5) return undefined;
			throw error;
		}
	}
	function flushProgress() {
		if (!progressDirty) return;
		saveProgress();
		progressDirty = false;
	}
	function flushConsumed() {
		if (!consumed.size) return;
		const latest = load();
		let dirty = false;
		for (const [name, t] of latest) {
			if (t.enabled && t.mode === "once" && consumed.has(triggerId(name, t))) {
				t.enabled = false;
				dirty = true;
			}
		}
		if (dirty) save(latest);
		release(consumed);
	}
	const acknowledge = (messages: import("@earendil-works/pi-coding-agent").AgentEndEvent["messages"], ctx: ExtensionContext) => {
		if (!delivery) return;
		const token = delivery.token;
		const index = messages.findIndex(message => message.role === "custom" && message.customType === deliveryType && (message.details as { token?: unknown } | undefined)?.token === token);
		// Pi's agent_end can omit the starting custom message from event.messages.
		// Correlate it against the persisted branch in that case.
		const branch = index < 0 ? ctx.sessionManager?.getBranch() ?? [] : [];
		const entryIndex = branch.findIndex(entry => entry.type === "custom_message" && entry.customType === deliveryType && (entry.details as { token?: unknown } | undefined)?.token === token);
		if (index < 0 && entryIndex < 0) return;
		const candidates = index >= 0 ? messages.slice(index + 1) : branch.slice(entryIndex + 1).flatMap(entry => entry.type === "message" ? [entry.message] : []);
		const response = candidates.reverse().find(message => message.role === "assistant");
		if (!response || response.role !== "assistant") return;
		if (response.stopReason === "aborted" || response.stopReason === "error") {
			pause(ctx, response.stopReason === "aborted" ? "Follow-up aborted." : "Follow-up failed.");
			return;
		}
		const { advanced, claims } = delivery;
		delivery = undefined;
		for (const [id, step] of advanced) steps.set(id, step);
		for (const [id, lock] of claims) consumed.set(id, lock);
		progressDirty ||= advanced.size > 0;
		try { flushConsumed(); flushProgress(); }
		catch (error) { ctx.ui.notify(`Context trigger ran, but progress could not be saved; will retry: ${String(error)}`, "error"); }
	};
	pi.on("agent_end", ({ messages }) => { if (delivery) endedMessages = messages; });
	const gate = readiness(pi, 'Context follow-up');
	let wake: NodeJS.Timeout | undefined;
	function cancelWait() {
		clearTimeout(wake); wake = undefined; gate.cancel();
	}
	pi.on('session_tree', cancelWait);
	pi.on("session_shutdown", () => { cancelWait(); abandon(); release(consumed); });
	pi.on("session_start", (_, ctx) => {
		cancelWait(); abandon();
		paused = false;
		endedMessages = [];
		progressDirty = false;
		steps.clear();
		for (const entry of ctx.sessionManager?.getBranch() ?? []) {
			if (entry.type === "compaction") steps.clear();
			if (entry.type === "custom" && entry.customType === progressType && entry.data && typeof entry.data === "object") {
				steps.clear();
				for (const [name, step] of Object.entries(entry.data)) {
					if (typeof step === "number" && Number.isSafeInteger(step) && step > 1) steps.set(name, step);
				}
			}
		}
	});
	pi.on("session_compact", () => {
		steps.clear();
		progressDirty = false;
		// An in-flight delivery cannot advance milestones in the new window.
		delivery?.advanced.clear();
	});
	const evaluate = (ctx: ExtensionContext, manual = false) => {
		const usage = ctx.getContextUsage()?.percent;
		if (usage == null || !Number.isFinite(usage)) {
			if (manual) ctx.ui.notify("Pi has no current context usage estimate. Try after a model response.", "warning");
			return;
		}
		if (delivery) {
			if (manual) ctx.ui.notify("Pi has not confirmed the pending follow-up. It will not be resent.", "warning");
			return;
		}
		if (paused && !manual) return;
		if (manual) paused = false;
		const claims = new Map<string, DatabaseSync>();
		try {
			flushConsumed();
			flushProgress();
			const triggers = load();
			const due: string[] = [];
			let snippets: ReturnType<typeof snippetsById> | undefined;
			const blocked = new Set<string>();
			const advanced = new Map<string, number>();
			for (const [name, t] of triggers) {
				const id = triggerId(name, t);
				const step = steps.get(id) ?? 1;
				const threshold = units(t.percent);
				const used = units(Math.min(usage, 100));
				if (threshold < 1 || !t.enabled || (t.mode === "window" && step > 1) || used < threshold * step) continue;
				const source = t.snippetId ? (snippets ??= snippetsById()) : undefined;
				const prompt = t.snippetId ? source?.records?.get(t.snippetId)?.text : t.prompt;
				if (!prompt?.trim()) {
					const issue = source?.error ? "Snippet store unavailable" : "Missing or empty snippet";
					const key = JSON.stringify([id, t.snippetId, issue]);
					blocked.add(key);
					if (manual || !warnedLinks.has(key)) ctx.ui.notify(`${name}: ${issue}. Trigger not sent.`, "warning");
					warnedLinks.add(key);
					continue;
				}
				if (t.mode === "once") {
					const lock = claim(id);
					if (!lock) continue;
					claims.set(id, lock);
					if (![...load()].some(([n, current]) => current.enabled && current.mode === "once" && triggerId(n, current) === id)) {
						lock.close(); claims.delete(id); continue;
					}
				}
				else advanced.set(id, t.mode === "window" ? 2 : Math.floor(used / threshold) + 1);
				due.push(prompt);
			}
			for (const key of warnedLinks) if (!blocked.has(key)) warnedLinks.delete(key);
			if (due.length) {
				const token = randomUUID();
				const cancel = gate.reserve(ctx);
				if (!cancel) {
					// Do not keep a database lock while waiting. Check the current
					// context and the current trigger settings again before sending.
					release(claims);
					if (!wake) {
						wake = setTimeout(function retry() {
							if (!gate.ready(ctx)) { wake = setTimeout(retry, 250); wake.unref(); return; }
							wake = undefined;
							if (manual || allowAutomaticDispatch()) evaluate(ctx, manual);
							if (!delivery && !wake) pi.events?.emit('narada:threshold-released', ctx);
						}, 250);
						wake.unref();
					}
					return;
				}
				cancelWait();
				delivery = { token, claims, advanced };
				try { pi.sendMessage({ customType: deliveryType, content: due.join("\n\n"), display: true, details: { token } }, { triggerTurn: true, deliverAs: "followUp" }); }
				catch (error) { cancel(); throw error; }
				if (manual) ctx.ui.notify(`At ${usage.toFixed(2)}%: requested ${due.length} trigger(s).`, "info");
			} else if (manual) ctx.ui.notify(`At ${usage.toFixed(2)}%: no trigger due. ${[...triggers].map(([name, t]) => {
				const step = steps.get(triggerId(name, t)) ?? 1;
				const next = units(t.percent) * step / 1_000_000;
				return `${name}: ${!t.enabled ? "off" : (t.mode === "window" && step > 1) || next > 100 ? "waiting for compaction" : `next ${next}%`}`;
			}).join("; ") || "No saved triggers."}`, "info");
		} catch (error) {
			if (delivery?.claims === claims) abandon();
			else release(claims);
			ctx.ui.notify(`Context triggers: ${String(error)}`, "error");
		}
	};
	const handledSettles = new WeakSet<object>();
	function settle(event: object, ctx: ExtensionContext) {
		if (handledSettles.has(event)) return;
		handledSettles.add(event);
		const messages = endedMessages;
		endedMessages = [];
		if ("aborted" in event && event.aborted === true) {
			cancelWait();
			if (delivery) pause(ctx, "Follow-up aborted.");
			return;
		}
		if (delivery) {
			acknowledge(messages, ctx);
			if (delivery) acknowledge([], ctx);
			if (delivery && !paused) {
				paused = true;
				ctx.ui.notify("Context triggers paused: Pi did not confirm the follow-up. It will not be resent.", "warning");
			}
		}
		if (allowAutomaticDispatch()) evaluate(ctx);
	}
	pi.on("agent_settled", settle);
	// The repeat-cycle handler can run first. Evaluate the same boundary once,
	// then reserve it for Ledger if a follow-up is pending.
	pi.events?.on("narada:repeat-cycle-settled", (data: unknown) => {
		const request = data as { event: object; ctx: ExtensionContext; reply: (status: "wait" | "paused" | "ready") => void };
		settle(request.event, request.ctx);
		request.reply(delivery || wake ? "wait" : paused ? "paused" : "ready");
	});
	pi.registerCommand("on-context-threshold", {
		description: "Open the context trigger list. Use help for direct commands.",
		handler: async (args, ctx) => {
			const input = args.trim() || "list";
			if (input === "check") {
				if (!ctx.isIdle()) return ctx.ui.notify("An agent run is active; triggers will be checked when it settles.", "info");
				return evaluate(ctx, true);
			}
			const browsing = input === "list" && ctx.hasUI;
			let selectedName: string | undefined;
			let selectedIndex = 0;
			let exit = false;
			const run = async () => {
			try {
				let triggers: Map<string, Trigger>;
				try { triggers = load(); } catch (error) { exit = true; throw error; }
				let [, verb, name, rest]: (string | undefined)[] = /^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/.exec(input) ?? [];
				let snippets: ReturnType<typeof snippetsById> | undefined;
				const linked = (t: Trigger) => {
					const record = t.snippetId ? (snippets ??= snippetsById()).records?.get(t.snippetId) : undefined;
					return record?.text.trim() ? record : undefined;
				};
				const linkIssue = () => snippets?.error ? "Snippet store unavailable" : "Missing snippet";
				const promptText = (t: Trigger) => t.snippetId ? linked(t)?.text ?? `${linkIssue()}. This trigger will not run.` : t.prompt;
				const describe = (name: string, t: Trigger) => `${name}: ${t.enabled ? "On" : "Off"} · ${t.mode === "window" ? "once per context window" : t.mode} · ${t.percent}%${t.snippetId ? linked(t) ? ` · Snippet: ${linked(t)!.title.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")}` : ` · ${linkIssue()}` : ""}`;
				const show = (name: string, t: Trigger) => ctx.ui.notify(`${describe(name, t)}\n\nCurrent text:\n${promptText(t)}`, "info");
				if (!verb) return ctx.ui.notify(help, "info");
				if (verb === "help") return ctx.ui.notify(help, "info");
				if (browsing) {
					const { matchesKey } = await tuiHelpers().catch(error => { exit = true; throw error; });
					const names = [...triggers.keys()].sort();
					exit = true; // A failed picker setup must not reopen in a loop.
					if ([...triggers.values()].some(t => t.snippetId)) snippets = snippetsById();
					const choice = await ctx.ui.custom<{ action: string; name?: string } | undefined>((tui, theme, keys, done) => {
						const remembered = selectedName === undefined ? -1 : names.indexOf(selectedName);
						let index = remembered >= 0 ? remembered : Math.min(selectedIndex, Math.max(0, names.length - 1));
						return {
							invalidate() {},
							render(width) {
								const start = Math.min(Math.max(0, index - 4), Math.max(0, names.length - 9));
								const clip = (line: string) => line.slice(0, width);
								return [clip("Context triggers (↑ ↓)"), "",
									...(!names.length ? [clip("No saved triggers")] : names.slice(start, start + 9).map((n, row) => {
										const active = start + row === index;
										const label = clip(`${active ? "> " : "  "}${describe(n, triggers.get(n)!)}`);
										return active ? theme.fg("accent", label) : label;
									})), "",
									...[(names.length ? ["Enter: view", "Ctrl+E: edit", "Ctrl+T: toggle", "Ctrl+R: rename", "Ctrl+L: clone", "Ctrl+D: delete"] : []).concat("Ctrl+I: add", "Esc: close")].flatMap(hints => {
										const rows: string[] = [];
										let row = "";
										for (const hint of hints) {
											if (row && row.length + hint.length + 3 > width) { rows.push(row); row = ""; }
											row = row ? `${row}   ${hint}` : clip(hint);
										}
										return [...rows, row].map(text => theme.fg("muted", text));
									}), ""];
							},
							handleInput(data) {
								if (matchesKey(data, "ctrl+i") || matchesKey(data, "tab")) return done({ action: "add", name: names[index] });
								if (keys.matches(data, "tui.select.cancel")) return done(undefined);
								const selected = names[index];
								if (!selected) return;
								if (matchesKey(data, "ctrl+t")) {
									try {
										const latest = load();
										const current = latest.get(selected);
										if (!current) throw new Error(`Trigger no longer exists: ${selected}`);
										latest.set(selected, { ...current, enabled: !current.enabled });
										save(latest);
										triggers.set(selected, latest.get(selected)!);
										tui.requestRender();
									} catch (error) { ctx.ui.notify(`Context triggers: ${String(error)}`, "error"); }
									return;
								}
								const shortcuts = [["ctrl+e", "edit"], ["ctrl+r", "rename"], ["ctrl+l", "clone"], ["ctrl+d", "delete"]] as const;
								for (const [key, action] of shortcuts) if (matchesKey(data, key)) return done({ name: selected, action });
								if (keys.matches(data, "tui.select.confirm")) return done({ name: selected, action: "status" });
								if (keys.matches(data, "tui.select.up")) index = (index + names.length - 1) % names.length;
								else if (keys.matches(data, "tui.select.down")) index = (index + 1) % names.length;
								else return;
								tui.requestRender();
							},
						};
					});
					if (!choice) return;
					exit = false;
					if (choice.name !== undefined) {
						selectedName = choice.name;
						selectedIndex = names.indexOf(choice.name);
					}
					if (choice.action === "add") {
						verb = "add";
						name = (await ctx.ui.input("Trigger name"))?.trim();
						if (name === undefined) return;
					} else {
						name = choice.name!;
						verb = choice.action;
						if (verb === "rename" || verb === "clone") rest = (await ctx.ui.input("New trigger name", verb === "clone" ? `${name}-copy` : name))?.trim();
						if ((verb === "rename" || verb === "clone") && rest === undefined) return;
					}
				}
				if ((verb === "status" && !name) || verb === "list") return ctx.ui.notify([...triggers].map(([n,t]) => `${describe(n,t)}\n${promptText(t)}`).join("\n\n") || "No saved triggers.", "info");
				const legacy = /^(?:(?:every|once)\s+)?\d/.test(input);
				if (legacy) { name = "default"; verb = "set"; rest = input; }
				name ??= "default";
				if (!nameValid(name)) throw new Error("Use letters, numbers, hyphens or underscores for the trigger name.");
				const previous = triggers.get(name);
				if (verb === "add" && previous) throw new Error(`Trigger already exists: ${name}`);
				if (!["add", "set"].includes(verb) && !previous) throw new Error(`No trigger named ${name}.`);
				if (verb === "status") {
					if (!browsing) return show(name, previous!);
					const t = previous!;
					const { wrapTextWithAnsi } = await tuiHelpers();
					await ctx.ui.custom<void>((tui, theme, keys, done) => {
						let offset = 0;
						let maxOffset = 0;
						return {
							invalidate() {},
							render(width) {
								const lines = wrapTextWithAnsi(promptText(t).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " "), Math.max(1, width));
								maxOffset = Math.max(0, lines.length - 10);
								offset = Math.min(offset, maxOffset);
								return [describe(name!, t).slice(0, width), "", ...lines.slice(offset, offset + 10), "", theme.fg("muted", "↑ ↓ scroll   Enter / Esc: back".slice(0, width)), ""];
							},
							handleInput(data) {
								if (keys.matches(data, "tui.select.confirm") || keys.matches(data, "tui.select.cancel")) return done();
								if (keys.matches(data, "tui.select.up")) offset = Math.max(0, offset - 1);
								else if (keys.matches(data, "tui.select.down")) offset = Math.min(maxOffset, offset + 1);
								else return;
								tui.requestRender();
							},
						};
					});
					return;
				}
				let replacement = previous;
				if (["add", "set", "edit"].includes(verb)) {
					let source: { prompt: string; snippetId?: string } | undefined;
					if (rest === undefined && input === "list") {
						const spec = await ctx.ui.input("Threshold: [every|once] <percent>", previous ? `${previous.mode === "window" ? "" : previous.mode + " "}${previous.percent}` : "");
						if (spec === undefined) return;
						rest = spec.trim();
						while (!source) {
							snippets = undefined;
							const current = previous?.snippetId ? linked(previous) : undefined;
							const options = current ? ["Keep linked snippet", "Change snippet", "Copy to editable text"] : previous?.snippetId ? ["Enter replacement text", "Choose another snippet"] : ["Enter text", "Use a saved snippet"];
							const choice = await ctx.ui.select(previous?.snippetId && !current ? `Prompt source: ${linkIssue()}` : "Prompt source", options);
							if (!choice) return;
							let id: string | undefined;
							if (choice === "Keep linked snippet") id = previous!.snippetId;
							else if (choice === "Change snippet" || choice === "Use a saved snippet" || choice === "Choose another snippet") {
								try { id = await pickSnippet(ctx, loadSnippets(snippetsPath)); }
								catch (error) { ctx.ui.notify(`Cannot open snippets: ${String(error)}`, "warning"); }
							} else {
								const prompt = await ctx.ui.editor(`Prompt for ${name}`, current?.text ?? previous?.prompt ?? defaultPrompt);
								if (prompt !== undefined) source = { prompt };
							}
							if (id) {
								const latest = snippetsById();
								if (latest.records?.get(id)?.text.trim()) source = { prompt: "", snippetId: id };
								else ctx.ui.notify(latest.error ? "Snippet store unavailable. Choose a different prompt source." : "The snippet is missing or empty. Choose a different prompt source.", "warning");
							}
						}
					}
					const match = /^(?:(every|once)\s+)?(\d+(?:\.\d{1,6})?)%?(?:\s+([\s\S]+))?$/.exec(rest ?? "");
					const mode = match?.[1] === "every" ? "every" : match?.[1] === "once" ? "once" : "window";
					source ??= match?.[3] !== undefined ? { prompt: match[3] } : { prompt: previous?.prompt ?? defaultPrompt, snippetId: previous?.snippetId };
					replacement = { percent: Number(match?.[2]), mode, ...source, enabled: verb === "edit" ? previous!.enabled : true };
					replacement.id = previous && verb === "edit" && previous.mode === mode && previous.percent === replacement.percent ? triggerId(name, previous) : randomUUID();
					if (!valid(replacement)) throw new Error("Enter a percentage greater than 0 and at most 100, and nonempty prompt text.");
				} else if (verb === "on" || verb === "off") replacement = { ...previous!, enabled: verb === "on" };
				else if (verb === "delete") { if (!await ctx.ui.confirm("Delete trigger?", name)) return; }
				else if (verb !== "clone" && verb !== "rename") throw new Error(help);
				triggers = load();
				if (JSON.stringify(triggers.get(name)) !== JSON.stringify(previous)) throw new Error("Trigger changed while the command was open; retry.");
				if (verb === "clone" || verb === "rename") {
					if (!rest || !nameValid(rest) || triggers.has(rest)) throw new Error("Choose a valid, unused trigger name.");
					triggers.set(rest, { ...previous!, id: verb === "clone" ? randomUUID() : triggerId(name, previous!), enabled: verb === "clone" ? false : previous!.enabled });
				}
				if (verb === "delete" || verb === "rename") triggers.delete(name);
				else if (verb !== "clone") triggers.set(name, replacement!);
				save(triggers);
				if (previous && (verb === "delete" || (replacement?.id && replacement.id !== triggerId(name, previous)))) {
					if (steps.delete(triggerId(name, previous))) { progressDirty = true; flushProgress(); }
				}
				const target = verb === "rename" || verb === "clone" ? rest! : name;
				const current = triggers.get(target);
				if (browsing) { selectedName = current ? target : undefined; return; }
				if (current) show(target, current);
				else ctx.ui.notify(`Deleted trigger ${name}.`, "info");
			} catch (error) { ctx.ui.notify(`Context triggers: ${error instanceof Error ? error.message : String(error)}`, "error"); }
			};
			do { await run(); } while (browsing && !exit);
		},
	});
}
