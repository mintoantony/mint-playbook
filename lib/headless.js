'use strict';
// Headless (unattended) runs. The runner marks a run in two ways the agent cannot undo: the
// PLAYBOOK_HEADLESS=1 environment variable on the `claude -p` process (hooks inherit it from
// Claude Code, not from the agent's shell) and its own record in .playbook/headless.json
// (always denied to agents). Either one makes the hooks fail closed, turns any "ask" into a
// denial that parks the item, and honours the .playbook/STOP kill switch.
const fs = require('node:fs');
const path = require('node:path');
const { stateDir } = require('./paths');

const ENV = 'PLAYBOOK_HEADLESS';
const recordFile = (root) => path.join(stateDir(root), 'headless.json');
const stopFile = (root) => path.join(stateDir(root), 'STOP');
const parkFile = (root) => path.join(stateDir(root), 'parked.jsonl');

function isHeadless(root, env = process.env) {
  if (env[ENV] === '1') return true;
  return !!root && fs.existsSync(recordFile(root));
}

// The reason in .playbook/STOP (or a default), or null when no stop is set.
function stopped(root) {
  if (!root) return null;
  let text;
  try { text = fs.readFileSync(stopFile(root), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    return 'STOP file present but unreadable';
  }
  return text.trim() || 'stopped by a person';
}

// The runner's side: mark a run, clear it, and stop every runner.
function mark(root, run) {
  fs.mkdirSync(stateDir(root), { recursive: true });
  fs.writeFileSync(recordFile(root), JSON.stringify({ run: run || null, pid: process.pid, at: new Date().toISOString() }) + '\n');
}
function clear(root) { fs.rmSync(recordFile(root), { force: true }); }
function stop(root, reason) {
  fs.mkdirSync(stateDir(root), { recursive: true });
  fs.writeFileSync(stopFile(root), `${reason || 'stopped by a person'}\n`);
}

// Records why an item stopped for a person; the runner reads these and parks the item.
function park(root, entry) {
  if (!root) return;
  try {
    fs.mkdirSync(stateDir(root), { recursive: true });
    fs.appendFileSync(parkFile(root), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* the denial still stands */ }
}

function parked(root) {
  try {
    return fs.readFileSync(parkFile(root), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

module.exports = { ENV, recordFile, stopFile, parkFile, isHeadless, stopped, mark, clear, stop, park, parked };
