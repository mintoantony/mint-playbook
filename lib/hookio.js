'use strict';
const fs = require('node:fs');

const out = (event, fields) => ({ hookSpecificOutput: { hookEventName: event, ...fields } });
const deny = (event, reason) => out(event, { permissionDecision: 'deny', permissionDecisionReason: reason });
const ask = (event, reason) => out(event, { permissionDecision: 'ask', permissionDecisionReason: reason });
const allow = (event, reason) => out(event, { permissionDecision: 'allow', permissionDecisionReason: reason });
const context = (event, text) => out(event, { additionalContext: text });

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

// Main repository root for the hook's cwd, or null. Never throws.
function rootOf(input) {
  try {
    const loc = require('./paths').locate((input && input.cwd) || process.cwd());
    return loc ? loc.mainRoot : null;
  } catch { return null; }
}

// Headless rules for PreToolUse (lib/headless.js): the kill switch denies everything, an
// error denies instead of allowing, and an "ask" becomes a denial that parks the item.
// Returns null when the run is not headless.
function headlessRun(handler, raw) {
  const headless = require('./headless');
  const EVENT = 'PreToolUse';
  if (!headless.isHeadless()) return null;
  let input = null;
  try { input = JSON.parse(raw); } catch { /* handled below */ }
  const root = headless.runRoot(rootOf(input));
  const pre = !input || input.hook_event_name === EVENT || input.hook_event_name === undefined;
  const tool = input && input.tool_name;
  if (!root) {
    return { result: pre ? deny(EVENT, 'Headless run with no known repository (set PLAYBOOK_HEADLESS_ROOT): denied') : null };
  }
  const stop = headless.stopped(root);
  if (stop && pre) return { result: deny(EVENT, `Headless run stopped (.playbook/STOP): ${stop}`) };
  let result;
  try {
    if (!input) throw new Error('unreadable hook input');
    result = handler(input);
  } catch (err) {
    process.stderr.write(`mint-playbook hook error: ${err && err.message}\n`);
    return { result: pre ? deny(EVENT, `Hook error in a headless run (fails closed): ${err && err.message}`) : null };
  }
  const o = result && result.hookSpecificOutput;
  if (o && o.permissionDecision === 'ask') {
    const ti = JSON.stringify((input && input.tool_input) || null);
    headless.park(root, {
      tool, reason: o.permissionDecisionReason, session: (input && input.session_id) || null,
      cwd: (input && input.cwd) || null, input: ti.length > 500 ? `${ti.slice(0, 500)}…` : ti,
    });
    return { result: deny(EVENT, `Parked for a person (headless run, no one to ask): ${o.permissionDecisionReason}`) };
  }
  return { result };
}

// handler(input) -> result|null. handler.onError(err, rawStdin) -> result|null.
// Default onError logs to stderr and allows (prints nothing). In a headless run the rules of
// headlessRun apply instead. Always exits 0.
function run(handler) {
  const raw = readStdin();
  let result = null;
  let h = null;
  try { h = headlessRun(handler, raw); } catch (err) {
    // Deciding whether the run is headless failed: deny if the environment says it is.
    if (process.env.PLAYBOOK_HEADLESS === '1') h = { result: deny('PreToolUse', `Hook error in a headless run (fails closed): ${err && err.message}`) };
  }
  if (h) result = h.result;
  else {
    try {
      result = handler(JSON.parse(raw));
    } catch (err) {
      try {
        if (typeof handler.onError === 'function') result = handler.onError(err, raw);
        else process.stderr.write(`mint-playbook hook error: ${err && err.message}\n`);
      } catch (err2) {
        process.stderr.write(`mint-playbook hook error: ${err2 && err2.message}\n`);
      }
    }
  }
  if (result != null) process.stdout.write(JSON.stringify(result));
  process.exitCode = 0;
}

module.exports = { run, deny, ask, allow, context };
