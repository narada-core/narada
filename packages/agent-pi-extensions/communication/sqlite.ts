import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createWorkspace } from './domain.js';
import type { Batch } from './events.js';

const schema = `
  CREATE TABLE IF NOT EXISTS chat_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    operator TEXT NOT NULL,
    version INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS chat_batches (
    sequence INTEGER PRIMARY KEY,
    actor TEXT NOT NULL,
    operation TEXT NOT NULL,
    request TEXT NOT NULL,
    events TEXT NOT NULL CHECK (json_valid(events)),
    result TEXT NOT NULL,
    UNIQUE (actor, operation)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS run_starts (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    actor TEXT NOT NULL,
    room TEXT NOT NULL,
    inputs TEXT NOT NULL CHECK (json_valid(inputs))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS run_outcomes (
    id TEXT PRIMARY KEY REFERENCES run_starts(id),
    outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'silent', 'failed', 'abandoned'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS run_nonpublication (
    id TEXT PRIMARY KEY REFERENCES run_outcomes(id),
    reason TEXT NOT NULL CHECK (reason IN ('declined','empty','held','denied','discarded'))
  ) STRICT;
`;

export type NonPublication = 'declined' | 'empty' | 'held' | 'denied' | 'discarded';
export type RunOutcome = 'completed' | 'silent' | 'failed' | 'abandoned';

// One execution host per workspace. Other handles in this process can inspect
// its live runs without misclassifying them as interrupted.
const activeRuns = new Set<string>();

// One file per local workspace. No scheduler or provider is called on open.
export function openWorkspace(path: string, operator: string) {
  const db = new DatabaseSync(path);
  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* SQLite may have already rolled back. */ }
      throw error;
    }
  }

  try {
    db.exec('PRAGMA busy_timeout = 1500; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL');
    const workspace = createWorkspace(operator, {
      transaction,
      history(): Batch[] {
        const rows = db.prepare('SELECT actor, operation, request, events, result FROM chat_batches ORDER BY sequence').all();
        return rows.map(row => ({
          actor: String(row.actor), operation: String(row.operation), request: String(row.request),
          events: JSON.parse(String(row.events)), result: String(row.result),
        }));
      },
      append(batch) {
        // Do not let older clients silently ignore a policy they cannot enforce.
        if (batch.events.some(e => e.type === 'context.changed')) db.exec('UPDATE chat_identity SET version = 3');
        if (batch.events.some(e => e.type === 'delivery.changed')) db.exec('UPDATE chat_identity SET version = max(version, 2)');
        db.prepare('INSERT INTO chat_batches(actor, operation, request, events, result) VALUES (?, ?, ?, ?, ?)')
          .run(batch.actor, batch.operation, batch.request, JSON.stringify(batch.events), batch.result);
      },
    });
    transaction(() => {
      db.exec(schema);
      db.prepare('INSERT OR IGNORE INTO chat_identity VALUES (1, ?, 1)').run(operator);
      const identity = db.prepare('SELECT operator, version FROM chat_identity WHERE singleton = 1').get();
      if (identity?.version !== 1 && identity?.version !== 2 && identity?.version !== 3) throw Error('Unsupported workspace schema');
      if (identity.operator !== operator) throw Error('Workspace operator mismatch');
    });

    // A missing outcome means unknown, not permission to repeat the request.
    // The host retains these methods; a participant never receives the run log.
    const owned = new Set<string>();
    function startBatch<T extends { actor: string; room: string; inputs: string[] }>(select: () => T[]) {
      // Reserve the whole batch in one snapshot before any adapter can publish.
      const started = transaction(() => select().map(job => {
        const { actor, room, inputs } = job;
        const id = randomUUID();
        const visible = new Set(workspace.bind(actor).open(room).map(row => row.publication));
        if (inputs.some(input => !visible.has(input))) throw Error('Unavailable run input');
        db.prepare('INSERT INTO run_starts(id, actor, room, inputs) VALUES (?, ?, ?, ?)')
          .run(id, actor, room, JSON.stringify(inputs));
        return { id, job };
      }));
      for (const { id } of started) {
        owned.add(id);
        activeRuns.add(id);
      }
      return started;
    }
    function startNext<T extends { actor: string; room: string; inputs: string[] }>(select: () => T | undefined) {
      return startBatch(() => {
        const job = select();
        return job ? [job] : [];
      })[0];
    }
    const runs = {
      startBatch, startNext,
      start(actor: string, room: string, inputs: string[]) {
        return startNext(() => ({ actor, room, inputs }))!.id;
      },
      finish(id: string, outcome: RunOutcome, reason?: NonPublication) {
        if (activeRuns.has(id) && !owned.has(id)) throw Error('Run active on another handle');
        // Keep legacy outcome rows readable. Never persist unpublished text.
        transaction(() => {
          db.prepare('INSERT INTO run_outcomes(id, outcome) VALUES (?, ?)').run(id, outcome);
          if (reason) db.prepare('INSERT INTO run_nonpublication(id, reason) VALUES (?, ?)').run(id, reason);
        });
        owned.delete(id);
        activeRuns.delete(id);
      },
      history() {
        const rows = db.prepare(`SELECT s.id, s.actor, s.room, s.inputs, o.outcome, n.reason
          FROM run_starts s LEFT JOIN run_outcomes o ON o.id = s.id
          LEFT JOIN run_nonpublication n ON n.id = s.id ORDER BY s.sequence`).all();
        return rows.map(row => ({
          id: String(row.id), actor: String(row.actor), room: String(row.room),
          inputs: JSON.parse(String(row.inputs)) as string[],
          ...(row.reason ? { reason: row.reason as NonPublication } : {}),
          status: (row.outcome as RunOutcome | null) ?? (activeRuns.has(String(row.id)) ? 'running' as const : 'needs-review' as const),
        }));
      },
    };
    function close() {
      db.close();
      for (const id of owned) activeRuns.delete(id);
      owned.clear();
    }
    return { workspace, runs, operator, close };
  } catch (error) {
    db.close();
    throw error;
  }
}
