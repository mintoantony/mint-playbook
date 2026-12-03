'use strict';
// Headless (unattended) runs. The runner starts `claude -p` with PLAYBOOK_HEADLESS=1 and
// PLAYBOOK_HEADLESS_ROOT=<main repository root>; hooks inherit them from Claude Code, not from
// the agent's shell, so the agent cannot clear them. Only the environment makes a run
// headless: a person's own session in the same repository is never affected. The runner's
// record in .playbook/headless.json is for status only. A headless run fails closed, turns any
// "ask" into a denial that parks the item, and honours the .playbook/STOP kill switch.
const fs = require('node:fs');
const path = require('node:path');
const { stateDir, mainRoot } = require('./paths');

const ENV = 'PLAYBOOK_HEADLESS';
const ROOT_ENV = 'PLAYBOOK_HEADLESS_ROOT';
const recordFile = (root) => path.join(stateDir(root), 'headless.json');
const stopFile = (root) => path.join(stateDir(root), 'STOP');
const parkFile = (root) => path.join(stateDir(root), 'parked.jsonl');

function isHeadless(env = process.env) {
  return env[ENV] === '1';
}

// The repository a headless run works on: the runner's PLAYBOOK_HEADLESS_ROOT, never the
// hook's cwd (a nested repository there would have no STOP). Null when unset: the hook denies.
function runRoot(env = process.env) {
  if (!env[ROOT_ENV]) return null;
  const r = path.resolve(env[ROOT_ENV]);
  return mainRoot(r) || r; // a linked worktree resolves to its main checkout, where STOP lives
}

// The runner's record, for status: { run, pid, at } or null.
function runner(root) {
  try { return JSON.parse(fs.readFileSync(recordFile(root), 'utf8')); } catch { return null; }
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

// One entry per line; a torn line (a crash mid-append) is skipped, not fatal.
function parked(root) {
  let text;
  try { text = fs.readFileSync(parkFile(root), 'utf8'); } catch { return []; }
  const out = [];
  for (const l of text.split(/\r?\n/)) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* torn line */ }
  }
  return out;
}

module.exports = { ENV, ROOT_ENV, runRoot, runner, recordFile, stopFile, parkFile, isHeadless, stopped, mark, clear, stop, park, parked };
