// Dedicated worker. Never send a Pi object, provider message or exception here.
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { chmodSync } = require('node:fs');
let db;
function scalar(sql) { return Object.values(db.prepare(sql).get())[0]; }
function open() {
  db = new DatabaseSync(workerData);
  chmodSync(workerData, 0o600);
  // This log is disposable. Keep rollback pages and temporary sorts in RAM.
  db.exec(`PRAGMA busy_timeout=1500; PRAGMA journal_mode=MEMORY; PRAGMA temp_store=MEMORY; PRAGMA auto_vacuum=FULL;
    CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY, token TEXT UNIQUE, first INTEGER, last INTEGER,
      actor TEXT, operation TEXT, attempt INTEGER, event TEXT, cause TEXT, count INTEGER, plan TEXT, step INTEGER, readiness TEXT)`);
}
function trim() { db.exec('DELETE FROM history WHERE id IN (SELECT id FROM history ORDER BY id LIMIT 128)'); }
function processBatch({ rows, days, mb, filter }) {
  if (!db) open();
  const pages = Math.floor(mb * 1000000 / scalar('PRAGMA page_size'));
  db.prepare('DELETE FROM history WHERE first < ?').run(Date.now() - days * 86400000);
  while (scalar('PRAGMA page_count') > pages) trim();
  db.exec(`PRAGMA max_page_count=${pages}`);
  const insert = db.prepare('INSERT OR IGNORE INTO history VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?,?)');
  // SQLITE_FULL can roll back the whole transaction. Replay the batch,
  // not just the last row. Tokens make retries after a lost acknowledgement safe.
  while (rows.length) {
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const row of rows) insert.run(...row);
      db.exec('COMMIT');
      break;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (error.errcode !== 13 || !scalar('SELECT count(*) FROM history')) throw error;
      trim();
    }
  }
  const total = scalar('SELECT count(*) FROM history');
  if (!filter) return { total };
  const where = [], values = [];
  for (const [key, column] of Object.entries({ actor: 'actor=', operation: 'operation=', from: 'last>=', to: 'first<=', cycle: 'plan=', prompt: 'step=', failure: 'event=' })) {
    if (key === 'failure' && filter[key] !== undefined) {
      where.push("(event=? OR (event='failed' AND cause=?))"); values.push(filter[key], filter[key]);
    } else if (filter[key] !== undefined) { where.push(column + '?'); values.push(filter[key]); }
  }
  const results = db.prepare(`SELECT * FROM history ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 100`).all(...values);
  return { total, results };
}
parentPort.on('message', batch => {
  try { parentPort.postMessage(processBatch(batch)); }
  catch { try { db?.close(); } catch {} db = undefined; parentPort.postMessage({ failed: true }); }
});
