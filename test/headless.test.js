'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const headless = require('../lib/headless');
const { main } = require('../bin/playbook');

const root = path.join(__dirname, '..');

function repo() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-hl-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  return d;
}
function run(cwd, ...argv) {
  let out = '';
  let err = '';
  const code = main(['node', 'playbook', ...argv], {
    cwd, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
  });
  return { code, out, err };
}
function withRepo(fn) {
  const d = repo();
  try {
    assert.strictEqual(run(d, 'init', 'x', '--title', 'X').code, 0);
    fn(d);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
// Runs a hook script as Claude Code would. env: extra environment (PLAYBOOK_HEADLESS).
function hook(script, input, env = {}) {
  const e = { ...process.env, ...env };
  if (!('PLAYBOOK_HEADLESS' in env)) delete e.PLAYBOOK_HEADLESS;
  const r = spawnSync(process.execPath, [path.join(root, 'hooks', script)], {
    input: typeof input === 'string' ? input : JSON.stringify({ hook_event_name: 'PreToolUse', ...input }),
    encoding: 'utf8', env: e,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}
const HL = { PLAYBOOK_HEADLESS: '1' };
const staging = (d) => ({ tool_name: 'mcp__deploy_staging__release', cwd: d, tool_input: { version: '1.0' } });

test('an ask parks the item instead of waiting for a person', () => withRepo((d) => {
  assert.strictEqual(hook('release-gate.js', staging(d)).permissionDecision, 'ask', 'interactive: asks');
  const o = hook('release-gate.js', staging(d), HL);
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /^Parked for a person \(headless run, no one to ask\): Staging release of 1\.0: confirm/);
  const p = headless.parked(d);
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].tool, 'mcp__deploy_staging__release');
}));

test('the runner record in .playbook/ makes a run headless without the environment variable', () => withRepo((d) => {
  headless.mark(d, 'run-1');
  assert.strictEqual(hook('release-gate.js', staging(d)).permissionDecision, 'deny');
  headless.clear(d);
  assert.strictEqual(hook('release-gate.js', staging(d)).permissionDecision, 'ask');
}));

test('a hook error fails closed in a headless run', () => withRepo((d) => {
  fs.writeFileSync(path.join(d, '.playbook', 'state.json'), '{ not json');
  const write = { tool_name: 'Write', cwd: d, tool_input: { file_path: path.join(d, 'src', 'a.js'), content: 'x' } };
  // Interactive: the write guard's error handler allows writes outside .playbook.
  assert.strictEqual(hook('pre-write.js', write), null);
  const o = hook('pre-write.js', write, HL);
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /unreadable; a headless run fails closed/);
  // Unreadable hook input also denies.
  assert.match(hook('approval-guard.js', '{ broken', HL).permissionDecisionReason, /fails closed/);
  const bash = { tool_name: 'Bash', cwd: d, tool_input: { command: 'echo x > src/a.js' } };
  assert.strictEqual(hook('shell-write.js', bash, HL).permissionDecision, 'deny');
}));

test('STOP halts every tool call of a headless run, and only of a headless run', () => withRepo((d) => {
  const read = { tool_name: 'Read', cwd: d, tool_input: { file_path: path.join(d, 'README.md') } };
  assert.strictEqual(hook('pre-write.js', read, HL), null);
  const c = run(d, 'stop', 'incident', '42');
  assert.strictEqual(c.code, 0);
  assert.match(c.out, /every headless runner halts at its next step/);
  const o = hook('pre-write.js', read, HL);
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /Headless run stopped \(\.playbook\/STOP\): incident 42/);
  assert.strictEqual(hook('approval-guard.js', { tool_name: 'Bash', cwd: d, tool_input: { command: 'ls' } }, HL).permissionDecision, 'deny');
  assert.strictEqual(hook('pre-write.js', read), null, 'interactive sessions are not stopped');
  assert.match(run(d, 'status').out, /STOP: incident 42/);
  fs.rmSync(headless.stopFile(d));
  assert.strictEqual(hook('pre-write.js', read, HL), null);
}));

test('status shows a headless run and parked items', () => withRepo((d) => {
  headless.mark(d, 'r');
  headless.park(d, { tool: 't', reason: 'why' });
  const s = run(d, 'status').out;
  assert.match(s, /headless: yes/);
  assert.match(s, /parked: 1/);
}));
