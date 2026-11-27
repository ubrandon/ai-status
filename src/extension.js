'use strict';
const sessions = require('./sessions/extension');
const usage = require('./usage/extension');
const servers = require('./servers/extension');

// Each part registers its own views, status bar items and commands, so a failure in one leaves the other running.
function activate(context) {
  for (const part of [sessions, usage, servers]) {
    try { part.activate(context); } catch (error) { console.error(error); }
  }
}

function deactivate() {}

module.exports = { activate, deactivate };
