'use strict';
const { parentPort } = require('node:worker_threads');
const { readSummariesSqlite, readConversationStepsSqlite } = require('./antigravity-db');

// Reads Antigravity's databases for the chat list, one request at a time, so a wait on a busy database is spent here.
parentPort.on('message', ({ id, kind, file }) => {
  try {
    parentPort.postMessage({ id, value: kind === 'summaries' ? readSummariesSqlite(file) : readConversationStepsSqlite(file) });
  } catch (error) {
    parentPort.postMessage({ id, error: String(error?.message ?? error) });
  }
});
