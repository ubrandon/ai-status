'use strict';
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { DatabaseSync = undefined; }

const SUMMARY_QUERY = `
  SELECT conversation_id, title, preview, status, not_fully_idle, killed,
         last_modified_time, last_user_input_time, workspace_uris,
         parent_conversation_id, nesting_depth, step_count, raw_summary
  FROM conversation_summaries
`;

// Both reads wait on a busy database, so the extension runs them off its own thread (antigravity-worker.js).
function readSummariesSqlite(dbFile) {
  if (!fs.existsSync(dbFile)) return [];
  if (DatabaseSync) {
    const db = new DatabaseSync(dbFile, { readOnly: true, timeout: 1000 });
    try { return db.prepare(SUMMARY_QUERY).all(); }
    finally { db.close(); }
  }
  // Fallback when node:sqlite is unavailable: raw_summary is hex-encoded so JSON stays valid UTF-8.
  const query = `PRAGMA query_only=ON; SELECT conversation_id, title, preview, status, not_fully_idle, killed,
    last_modified_time, last_user_input_time, workspace_uris, parent_conversation_id, nesting_depth, step_count,
    hex(raw_summary) AS raw_summary_hex FROM conversation_summaries;`;
  const stdout = execFileSync('/usr/bin/sqlite3', ['-json', '-cmd', '.timeout 1000', dbFile, query], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (!stdout.trim()) return [];
  return JSON.parse(stdout).map((row) => ({
    ...row,
    raw_summary: row.raw_summary_hex ? Buffer.from(row.raw_summary_hex, 'hex') : null,
  }));
}

function readConversationStepsSqlite(convDbFile) {
  if (!fs.existsSync(convDbFile)) return undefined;
  const query = 'SELECT COUNT(*) AS step_count, COALESCE(SUM(CASE WHEN status IN (1, 2) THEN 1 ELSE 0 END), 0) AS active_steps FROM steps';
  try {
    let row;
    if (DatabaseSync) {
      const db = new DatabaseSync(convDbFile, { readOnly: true, timeout: 250 });
      try { row = db.prepare(query).get(); }
      finally { db.close(); }
    } else {
      const stdout = execFileSync('/usr/bin/sqlite3', ['-json', '-cmd', '.timeout 250', convDbFile, `PRAGMA query_only=ON; ${query};`], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
      row = stdout.trim() ? JSON.parse(stdout)[0] : undefined;
    }
    if (!row) return undefined;
    return { stepCount: Number(row.step_count) || 0, activeSteps: Number(row.active_steps) || 0 };
  } catch { return undefined; }
}

module.exports = { readSummariesSqlite, readConversationStepsSqlite };
