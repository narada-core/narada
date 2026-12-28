// One instance per session/branch generation. Only the host can open ports,
// take a batch, or replace the generation. Give each extension its own port.
export type Mode = 'steer' | 'followUp';
export type Receipt = Readonly<{ id: string }>;
type End = 'consumed' | 'handedOff' | 'withdrawn' | 'rejected' | 'replaced';
type State = 'queued' | 'inFlight' | End;
type Item = Readonly<{ receipt: Receipt; text: string; mode: Mode; literal: boolean }>;
type Record = { owner: symbol; state: State };

export function submissionQueue() {
  // Object identity, not the printable id, authenticates a receipt. The
  // registry does not retain completed text, extension state or participant IDs.
  const records = new WeakMap<Receipt, Record>();
  const pending: Item[] = [];
  let batch: readonly Item[] | undefined;
  let closed = false;

  function port(literal: boolean) {
    const owner = Symbol();
    function status(receipt: Receipt) {
      const entry = records.get(receipt);
      return entry?.owner === owner ? entry.state : undefined;
    }
    return Object.freeze({
      status,
      submit(text: string, mode: Mode): Receipt {
        if (closed) throw Error('Submission session ended');
        if (!text.trim() || (mode !== 'steer' && mode !== 'followUp')) throw Error('Invalid submission');
        const receipt = Object.freeze({ id: crypto.randomUUID() });
        records.set(receipt, { owner, state: 'queued' });
        pending.push(Object.freeze({ receipt, text, mode, literal }));
        return receipt;
      },
      withdraw(receipt: Receipt) {
        return status(receipt) === 'queued' && withdraw(receipt);
      },
    });
  }

  function withdraw(receipt: Receipt) {
    const index = pending.findIndex(item => item.receipt === receipt);
    if (index < 0) return false;
    records.get(receipt)!.state = 'withdrawn';
    pending.splice(index, 1);
    return true;
  }

  return {
    editor: port(false),
    extension: () => port(true),
    get size() { return pending.length + (batch?.length ?? 0); },
    // A cancelled compaction is not a withdrawal. Leave submissions queued
    // until the host can resume. Only an explicit dequeue restores editor text.
    dequeue() {
      const items = pending.splice(0);
      for (const item of items) records.get(item.receipt)!.state = 'withdrawn';
      return items.filter(item => !item.literal).map(item => item.text);
    },
    take(limit = 1) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw Error('Invalid batch size');
      if (closed || batch || !pending.length) return;
      // Only contiguous items of one mode can form a batch. Never sort by mode.
      const boundary = pending.findIndex(item => item.mode !== pending[0].mode);
      const items = Object.freeze(pending.splice(0, boundary < 0 ? limit : Math.min(limit, boundary)));
      batch = items;
      for (const item of items) records.get(item.receipt)!.state = 'inFlight';
      return Object.freeze({
        items,
        finish(result: 'consumed' | 'handedOff' | 'rejected' | 'retry') {
          if (batch !== items) return false;
          batch = undefined;
          for (const item of items) records.get(item.receipt)!.state = result === 'retry' ? 'queued' : result;
          if (result === 'retry') pending.unshift(...items);
          return true;
        },
      });
    },
    close() {
      closed = true;
      for (const item of pending) records.get(item.receipt)!.state = 'replaced';
      for (const item of batch ?? []) records.get(item.receipt)!.state = 'replaced';
      pending.length = 0;
      batch = undefined;
    },
  };
}
