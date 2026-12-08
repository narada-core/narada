export type QueueKind = "prompt" | "repeat";
export type QueueItem = Readonly<{ id: number; kind: QueueKind; text: string }>;
export type ConfirmedOutcome = { status: "finished" } | { status: "rejected" | "failed" | "aborted"; reason: string };
export type QueueOutcome = ConfirmedOutcome | { status: "unconfirmed"; reason: string };
export type StopRequest = () => boolean | Promise<boolean>;
type Attempt = { item: QueueItem; id: symbol; started: boolean; evidence?: ConfirmedOutcome; report: (outcome: ConfirmedOutcome) => void; stop?: StopRequest; stopping?: boolean };

/** Share one owner across queue replacements for the same host session. */
export class DispatchOwner {
	#attempt?: symbol;
	get busy(): boolean { return this.#attempt !== undefined; }
	acquire(id: symbol): boolean {
		if (this.busy) return false;
		this.#attempt = id;
		return true;
	}
	release(id: symbol): void {
		if (this.#attempt === id) this.#attempt = undefined;
	}
}
export type Dispatch = (item: QueueItem, attempt: Readonly<{
	id: symbol;
	confirmStart: (stop?: StopRequest) => boolean;
}>) => Promise<QueueOutcome>;

/** Session-local FIFO. The dispatch adapter must confirm outcomes for the exact attempt. */
export class WorkQueue {
	#items: QueueItem[] = [];
	#nextId = 1;
	#active?: Attempt;
	#blocked?: Readonly<{ itemId: number; attemptId: symbol; startConfirmed: boolean; outcome: Readonly<Exclude<QueueOutcome, { status: "finished" }>> }>;
	#editing = false;
	#disposed = false;

	constructor(
		private readonly classify: (text: string) => QueueKind,
		private readonly adapter?: Readonly<{ dispatch: Dispatch; owner: DispatchOwner }>,
	) {}

	get items(): readonly QueueItem[] { return this.#items.slice(); }
	get active(): QueueItem | undefined { return this.#active?.item; }
	get blocked() { return this.#blocked; }
	get phase(): "starting" | "running" | undefined {
		return this.#active ? this.#active.started ? "running" : "starting" : undefined;
	}
	get hasDispatchAdapter(): boolean { return this.adapter !== undefined; }
	get canDispatch(): boolean {
		return this.adapter !== undefined && !this.adapter.owner.busy && !this.#disposed && this.#items.length > 0 && !this.#active && !this.#editing && !this.#blocked;
	}

	add(text: string): QueueItem {
		if (this.#disposed) throw new Error("Queue is closed.");
		const kind = this.classify(text);
		const item = Object.freeze({ id: this.#nextId++, kind, text });
		this.#items.push(item);
		return item;
	}

	beginEdit(): () => void {
		if (this.#disposed || this.#editing) throw new Error("Queue editor is unavailable.");
		this.#editing = true;
		let ended = false;
		return () => {
			if (ended) return;
			ended = true;
			this.#editing = false;
		};
	}

	edit(item: QueueItem, text: string): boolean {
		const index = this.#items.indexOf(item);
		if (index < 0 || this.active === item || this.#blocked?.itemId === item.id) return false;
		this.#items[index] = Object.freeze({ id: item.id, kind: this.classify(text), text });
		return true;
	}

	remove(item: QueueItem): boolean {
		const index = this.#items.indexOf(item);
		if (index < 0 || this.active === item || this.#blocked?.itemId === item.id) return false;
		this.#items.splice(index, 1);
		return true;
	}

	resolveBlocked(action: "skip" | "retry"): boolean {
		if (!this.#blocked || this.#blocked.outcome.status === "unconfirmed") return false;
		if (action === "skip") this.#items.shift();
		this.#blocked = undefined;
		return true;
	}

	/** Call only with verified evidence for this attempt. A timeout is not evidence. */
	reconcile(attemptId: symbol, outcome: ConfirmedOutcome): boolean {
		const active = this.#active;
		if (active?.id === attemptId) {
			if (active.evidence || (active.started && outcome.status === "rejected")) return false;
			active.evidence = Object.freeze({ ...outcome });
			active.report(active.evidence);
			return true;
		}
		const blocked = this.#blocked;
		if (blocked?.attemptId !== attemptId || blocked.outcome.status !== "unconfirmed") return false;
		if (blocked.startConfirmed && outcome.status === "rejected") return false;
		this.#recordOutcome(blocked.itemId, attemptId, outcome.status !== "rejected", outcome);
		return true;
	}

	/** Explicit user request, not a side effect of closing the queue. */
	async stopActive(): Promise<"unavailable" | "accepted" | "rejected" | "unconfirmed"> {
		const active = this.#active;
		if (this.#disposed || !active?.stop || active.stopping) return "unavailable";
		active.stopping = true;
		try {
			if (!await active.stop()) return "rejected";
			active.stop = undefined;
			return "accepted";
		} catch {
			return "unconfirmed";
		} finally {
			active.stopping = false;
		}
	}

	#recordOutcome(itemId: number, attemptId: symbol, startConfirmed: boolean, outcome: QueueOutcome): void {
		if (outcome.status !== "unconfirmed") this.adapter?.owner.release(attemptId);
		if (this.#disposed && outcome.status !== "unconfirmed") {
			this.#blocked = undefined;
			return;
		}
		if (outcome.status === "finished") {
			this.#items.shift();
			this.#blocked = undefined;
		} else {
			this.#blocked = Object.freeze({ itemId, attemptId, startConfirmed, outcome: Object.freeze({ ...outcome }) });
		}
	}

	async runNext(): Promise<QueueOutcome | undefined> {
		const item = this.#items[0];
		if (!this.canDispatch || !this.adapter || !item) return;
		let report!: Attempt["report"];
		const evidence = new Promise<ConfirmedOutcome>(resolve => { report = resolve; });
		const attempt: Attempt = { item, id: Symbol(), started: false, report };
		if (!this.adapter.owner.acquire(attempt.id)) return;
		this.#active = attempt;
		let outcome: QueueOutcome;
		try {
			outcome = await Promise.race([this.adapter.dispatch(item, {
				id: attempt.id,
				confirmStart: stop => {
					if (this.#active !== attempt || attempt.started || attempt.evidence) return false;
					attempt.started = true;
					attempt.stop = stop;
					return true;
				},
			}), evidence]);
			if (outcome.status !== "unconfirmed" && attempt.started === (outcome.status === "rejected")) {
				outcome = { status: "unconfirmed", reason: "Adapter outcome conflicts with start confirmation." };
			}
		} catch (error) {
			outcome = { status: "unconfirmed", reason: String(error) };
		}
		if (this.#active !== attempt) return;
		this.#active = undefined;
		outcome = attempt.evidence ?? outcome;
		this.#recordOutcome(item.id, attempt.id, attempt.started || (attempt.evidence !== undefined && outcome.status !== "rejected"), outcome);
		return this.#disposed ? undefined : outcome;
	}

	/** Discard local items, but keep ownership until the handed-off attempt is resolved. */
	dispose(): void {
		this.#disposed = true;
		this.#items = [];
		if (this.#blocked?.outcome.status !== "unconfirmed") this.#blocked = undefined;
	}
}
