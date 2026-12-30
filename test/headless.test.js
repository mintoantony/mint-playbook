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
// Runs a hook script as Claude Code would. env: the runner's environment, if any.
function hook(script, input, env = {}) {
  const e = { ...process.env };
  delete e.PLAYBOOK_HEADLESS;
  delete e.PLAYBOOK_HEADLESS_ROOT;
  Object.assign(e, env);
  const r = spawnSync(process.execPath, [path.join(root, 'hooks', script)], {
    input: typeof input === 'string' ? input : JSON.stringify({ hook_event_name: 'PreToolUse', ...input }),
    encoding: 'utf8', env: e,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}
const HL = (d) => ({ PLAYBOOK_HEADLESS: '1', PLAYBOOK_HEADLESS_ROOT: d });
function passSecurity(d) {
  const report = {checkedAt: new Date().toISOString(), vendor: 'pass', kev: 'pass', dependencies: 'pass',
    regression: 'pass', tests: 1, unresolved: 0};
  fs.writeFileSync(path.join(d, 'security.cjs'), 'console.log(' + JSON.stringify(JSON.stringify(report)) + ')');
  assert.equal(run(d, 'config', 'set', 'threatTest', 'node security.cjs').code, 0);
  assert.equal(run(d, 'threat-check', 'staging', '--version', '1.0').code, 0);
}
const staging = (d) => ({ tool_name: 'mcp__deploy_staging__release', cwd: d, session_id: 's1', tool_input: { version: '1.0' } });

test('an ask parks the item instead of waiting for a person', () => withRepo((d) => {
  passSecurity(d);
  assert.strictEqual(hook('release-gate.js', staging(d)).permissionDecision, 'ask', 'interactive: asks');
  const o = hook('release-gate.js', staging(d), HL(d));
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /^Parked for a person \(headless run, no one to ask\): Staging release of 1\.0: confirm/);
  const p = headless.parked(d);
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].tool, 'mcp__deploy_staging__release');
  assert.strictEqual(p[0].session, 's1');
  assert.match(p[0].input, /"version":"1.0"/);
  // A torn line does not hide the others.
  fs.appendFileSync(headless.parkFile(d), '{"tor');
  assert.strictEqual(headless.parked(d).length, 1);
}));

test('the runner record never makes a person\'s own session headless', () => withRepo((d) => {
  headless.mark(d, 'run-1');
  passSecurity(d);
  assert.strictEqual(hook('release-gate.js', staging(d)).permissionDecision, 'ask');
  headless.stop(d, 'x');
  const read = { tool_name: 'Read', cwd: d, tool_input: { file_path: path.join(d, 'README.md') } };
  assert.strictEqual(hook('pre-write.js', read), null, 'STOP does not block a person');
  assert.match(run(d, 'status').out, /headless runner: run-1/);
}));

test('a hook error or a corrupt state or config fails closed in a headless run', () => withRepo((d) => {
  const write = { tool_name: 'Write', cwd: d, tool_input: { file_path: path.join(d, 'src', 'a.js'), content: 'x' } };
  const bash = { tool_name: 'Bash', cwd: d, tool_input: { command: 'echo x > src/a.js' } };
  fs.writeFileSync(path.join(d, '.playbook', 'config.json'), '{ not json');
  for (const [script, input] of [['pre-write.js', write], ['shell-write.js', bash]]) {
    const o = hook(script, input, HL(d));
    assert.strictEqual(o && o.permissionDecision, 'deny', `${script} with a corrupt config`);
  }
  fs.writeFileSync(path.join(d, '.playbook', 'state.json'), '{ not json');
  // Interactive: the write guard's error handling allows writes outside .playbook.
  assert.strictEqual(hook('pre-write.js', write), null);
  let o = hook('pre-write.js', write, HL(d));
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /fails closed/);
  assert.strictEqual(hook('shell-write.js', bash, HL(d)).permissionDecision, 'deny');
  // Unreadable hook input denies; so does an approval command, whatever the state.
  assert.match(hook('approval-guard.js', '{ broken', HL(d)).permissionDecisionReason, /fails closed/);
  o = hook('approval-guard.js', { tool_name: 'Bash', cwd: d, tool_input: { command: 'node bin/playbook.js approve intent' } }, HL(d));
  assert.strictEqual(o.permissionDecision, 'deny');
}));

test('STOP halts every tool of a headless run, from any cwd', () => withRepo((d) => {
  const read = { tool_name: 'Read', cwd: d, tool_input: { file_path: path.join(d, 'README.md') } };
  assert.strictEqual(hook('pre-write.js', read, HL(d)), null);
  const c = run(d, 'stop', 'incident', '42');
  assert.strictEqual(c.code, 0);
  assert.match(c.out, /every headless runner halts at its next step/);
  const o = hook('pre-write.js', read, HL(d));
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /Headless run stopped \(\.playbook\/STOP\): incident 42/);
  // Tools no other hook matches go through the catch-all hook.
  for (const tool of ['Grep', 'WebFetch', 'Agent', 'mcp__github__merge_pull_request']) {
    assert.strictEqual(hook('headless-stop.js', { tool_name: tool, cwd: d, tool_input: {} }, HL(d)).permissionDecision, 'deny', tool);
  }
  // A cwd outside the repository, or in a nested repository, does not escape STOP.
  const nested = path.join(d, 'sub');
  fs.mkdirSync(nested);
  execFileSync('git', ['init', '-q'], { cwd: nested });
  for (const cwd of [os.tmpdir(), nested]) {
    const rm = { tool_name: 'Bash', cwd, tool_input: { command: `rm ${headless.stopFile(d)}` } };
    assert.strictEqual(hook('headless-stop.js', rm, HL(d)).permissionDecision, 'deny', cwd);
  }
  assert.strictEqual(hook('headless-stop.js', { tool_name: 'Grep', cwd: d, tool_input: {} }), null, 'not headless: nothing');
  assert.match(run(d, 'status').out, /STOP: incident 42/);
  fs.rmSync(headless.stopFile(d));
  assert.strictEqual(hook('pre-write.js', read, HL(d)), null);
}));

test('a headless run without PLAYBOOK_HEADLESS_ROOT denies, even from a nested repository', () => withRepo((d) => {
  const nested = path.join(d, 'sub');
  fs.mkdirSync(nested);
  execFileSync('git', ['init', '-q'], { cwd: nested });
  run(d, 'stop');
  const rm = { tool_name: 'Bash', cwd: nested, tool_input: { command: `rm ${headless.stopFile(d)}` } };
  assert.strictEqual(hook('headless-stop.js', rm, { PLAYBOOK_HEADLESS: '1' }).permissionDecision, 'deny');
}));

test('a linked worktree as PLAYBOOK_HEADLESS_ROOT still reads STOP from the main checkout', () => withRepo((d) => {
  const wt = d + '-wt';
  try {
    execFileSync('git', ['worktree', 'add', '-q', wt], { cwd: d });
    run(d, 'stop', 'halt');
    const o = hook('headless-stop.js', { tool_name: 'Grep', cwd: wt, tool_input: {} }, HL(wt));
    assert.match(o.permissionDecisionReason, /stopped .*halt/);
  } finally { fs.rmSync(wt, { recursive: true, force: true }); }
}));

test('a headless run with no root and no repository denies', () => {
  const o = hook('headless-stop.js', { tool_name: 'Grep', cwd: os.tmpdir(), tool_input: {} }, { PLAYBOOK_HEADLESS: '1' });
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /without PLAYBOOK_HEADLESS_ROOT/);
});

test('status shows parked items', () => withRepo((d) => {
  headless.park(d, { tool: 't', reason: 'why' });
  assert.match(run(d, 'status').out, /parked: 1/);
}));
