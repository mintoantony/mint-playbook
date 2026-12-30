#!/usr/bin/env node
'use strict';
const path = require('node:path');
const lib = (n) => require(path.join(__dirname, '..', 'lib', n));
const hookio = lib('hookio.js');
const guards = lib('guards.js');
const paths = lib('paths.js');
const state = lib('state.js');
const { readJson } = lib('store.js');

const EVENT = 'PreToolUse';

// Returns the state, or null when missing (plugin inactive). Throws when unreadable twice.
function loadState(root) {
  let last;
  for (let i = 0; i < 2; i++) {
    try {
      return state.load(root);
    } catch (e) { last = e; }
  }
  throw last;
}

function approvedChanges(root) {
  try {
    const v = readJson(path.join(root, 'release', 'approved-changes.json'), []);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// Optional (config tracker.changeStatuses, comma-separated): the change ticket must be a JIRA
// issue in one of those statuses. It fails closed: another tracker or no answer from JIRA denies.
// A hook that times out does not block, so JIRA gets TICKET_TIMEOUT_MS, well inside the hook's 10 s
// (hooks.json) with room for two node start-ups. An unparseable config.json throws: onError denies.
// ctx is the tracker seam ({ tracker }) for tests.
const TICKET_TIMEOUT_MS = 4000;
function ticketCheck(root, ctx = {}) {
  ctx = { timeoutMs: TICKET_TIMEOUT_MS, ...ctx };
  const cfg = readJson(path.join(paths.stateDir(root), 'config.json'), {}) || {};
  const raw = cfg['tracker.changeStatuses'];
  const want = String(raw || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!want.length) return undefined;
  return (ticket) => {
    let status;
    try {
      const a = lib('tracker/index.js').adapter(root, ctx);
      if (typeof a.issueStatus !== 'function') return `tracker.changeStatuses is set, but the tracker is ${a.name}; the change ticket check needs tracker jira.`;
      status = a.issueStatus(ticket);
    } catch (e) {
      return `Production needs change ticket ${ticket} confirmed in JIRA, and JIRA did not answer: ${e && e.message}`;
    }
    if (want.includes(status.toLowerCase())) return null;
    return `Change ticket ${ticket} is "${status}" in JIRA; production needs one of: ${want.join(', ')}.`;
  };
}

function handler(input) {
  const cwd = (input && input.cwd) || process.cwd();
  const loc = paths.locate(cwd);
  if (!loc) return null;
  const root = loc.mainRoot;
  const st = loadState(root);
  if (!st) return null;
  const r = guards.decideRelease({
    toolName: input.tool_name,
    toolInput: input.tool_input,
    state: st,
    slug: st.activeFeature,
    approvedChanges: approvedChanges(root),
    checkTicket: ticketCheck(root),
    checkThreats: (env, version) => lib('cli/threat-check.js').verified(root, loc.wtRoot, env, version),
  });
  return hookio[r.decision](EVENT, r.reason);
}

// A gate fails closed: deny on internal error.
handler.onError = (err) => hookio.deny(EVENT, `Release gate error: ${err && err.message}`);

module.exports = { handler, ticketCheck };
if (require.main === module) hookio.run(handler);
