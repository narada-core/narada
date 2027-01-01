// Dedicated worker. Never send a Pi object, provider message or exception here.
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { chmodSync } = require('node:fs');
let db;
function scalar(sql) { return Object.values(db.prepare(sql).get())[0]; }
function open() {
  db = new DatabaseSync(workerData);
  chmodSync(workerData, 0o600);
  // Old workers insert by position. Serialize schema inspection and repair before accepting batches.
  db.exec(`PRAGMA busy_timeout=1500; PRAGMA temp_store=MEMORY; PRAGMA auto_vacuum=FULL; BEGIN IMMEDIATE`);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY, token TEXT UNIQUE, first INTEGER, last INTEGER,
        actor TEXT, operation TEXT, attempt INTEGER, event TEXT, cause TEXT, count INTEGER, plan TEXT, step INTEGER, readiness TEXT);
      CREATE TABLE IF NOT EXISTS history_details (token TEXT PRIMARY KEY, details TEXT NOT NULL) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS history_delete_details AFTER DELETE ON history BEGIN
        DELETE FROM history_details WHERE token = OLD.token;
      END`);
    if (db.prepare('PRAGMA table_info(history)').all().some(column => column.name === 'details')) {
      db.exec(`INSERT OR REPLACE INTO history_details(token,details) SELECT token,details FROM history WHERE details IS NOT NULL;
        ALTER TABLE history DROP COLUMN details`);
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  // Keep rollback pages for routine log writes in RAM.
  db.exec('PRAGMA journal_mode=MEMORY');
}
function trim() { db.exec('DELETE FROM history WHERE id IN (SELECT id FROM history ORDER BY id LIMIT 128)'); }
function processBatch({ rows, days, mb, filter }) {
  if (!db) open();
  const pages = Math.floor(mb * 1000000 / scalar('PRAGMA page_size'));
  db.prepare('DELETE FROM history WHERE first < ?').run(Date.now() - days * 86400000);
  while (scalar('PRAGMA page_count') > pages) trim();
  db.exec(`PRAGMA max_page_count=${pages}`);
  const insert = db.prepare(`INSERT OR IGNORE INTO history
    (token,first,last,actor,operation,attempt,event,cause,count,plan,step,readiness) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  const detail = db.prepare('INSERT INTO history_details(token,details) VALUES(?,?)');
  // SQLITE_FULL can roll back the whole transaction. Replay the batch,
  // not just the last row. Tokens make retries after a lost acknowledgement safe.
  while (rows.length) {
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const row of rows) {
        // A running extension can start this worker after an upgrade.
        if (!Array.isArray(row) || (row.length !== 12 && row.length !== 13)) throw Error('Invalid diagnostic row');
        const details = row.length === 13 ? row[12] : null;
        if (insert.run(...row.slice(0, 12)).changes && details !== null) detail.run(row[0], details);
      }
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
  const results = db.prepare(`SELECT * FROM history LEFT JOIN history_details USING(token) ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 100`).all(...values);
  return { total, results };
}
parentPort.on('message', batch => {
  try { parentPort.postMessage(processBatch(batch)); }
  catch { try { db?.close(); } catch {} db = undefined; parentPort.postMessage({ failed: true }); }
});
