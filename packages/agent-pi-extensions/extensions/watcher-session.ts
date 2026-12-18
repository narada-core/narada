import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ReviewerLink = { sessionId: string; file: string; leafId: string };
function invalidLink(message: string): Error { return Object.assign(new Error(message), { name: "ReviewerLinkError" }); }
type Input = {
	storage: string;
	cwd: string;
	parentSessionId: string;
	watcherId?: string;
	model: NonNullable<ExtensionContext["model"]>;
	previous?: ReviewerLink;
	systemPrompt: string;
	prompt: string;
	signal: AbortSignal;
};

/** Run one exchange in a Pi-owned, persistent reviewer conversation. */
export async function reviewInSession(input: Input): Promise<{ text: string; link: ReviewerLink }> {
	const { cwd, previous, model, signal } = input;
	signal.throwIfAborted();
	const identity = [input.parentSessionId, model.provider, model.id];
	if (input.watcherId) identity.push(input.watcherId);
	const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
	const directory = join(input.storage, key);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	let manager;
	if (previous) {
		if (!/^[\w-]+\.jsonl$/u.test(previous.file)) throw invalidLink("Invalid watcher session link.");
		const file = join(directory, previous.file);
		if (!existsSync(file)) throw invalidLink("The linked watcher session is missing.");
		try { manager = SessionManager.open(file, directory, cwd); }
		catch { throw invalidLink("Cannot open the linked watcher session."); }
		if (manager.getSessionId() !== previous.sessionId || !manager.getEntry(previous.leafId)) throw invalidLink("Cannot restore the linked watcher session.");
		// Restore the exact checkpoint referenced by this parent branch, not the last line in the file.
		manager.branch(previous.leafId);
	} else {
		manager = SessionManager.create(cwd, directory);
	}
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		systemPromptOverride: () => input.systemPrompt,
		appendSystemPromptOverride: () => [],
	});
	await resourceLoader.reload();
	signal.throwIfAborted();
	const { session } = await createAgentSession({
		cwd, agentDir, model, thinkingLevel: "off", settingsManager, resourceLoader, sessionManager: manager, tools: [],
	});
	const abort = () => { void session.abort().catch(() => {}); };
	signal.addEventListener("abort", abort, { once: true });
	try {
		signal.throwIfAborted();
		if (session.model?.provider !== model.provider || session.model?.id !== model.id || session.getActiveToolNames().length) {
			throw new Error("The watcher session could not use the requested model without tools.");
		}
		await session.prompt(input.prompt);
		signal.throwIfAborted();
		const lastMessage = manager.getBranch().reverse().find(entry => entry.type === "message");
		if (lastMessage?.type !== "message" || lastMessage.message.role !== "assistant" || lastMessage.message.stopReason !== "stop") {
			throw new Error("The watcher session did not finish its review.");
		}
		const file = manager.getSessionFile(), leafId = manager.getLeafId();
		if (!file || !leafId) throw new Error("The watcher session did not save its reply.");
		return {
			text: lastMessage.message.content.flatMap(item => item.type === "text" ? [item.text] : []).join(""),
			link: { sessionId: manager.getSessionId(), file: basename(file), leafId },
		};
	} finally {
		signal.removeEventListener("abort", abort);
		session.dispose();
	}
}
