'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { main } = require('../bin/playbook');
const state = require('../lib/state');
const evidence = require('../lib/evidence');
const policy = require('../lib/policy');
const verdict = require('../lib/verdict');

const run = (cwd, ...argv) => {
  let out = ''; let err = '';
  const code = main(['node', 'playbook', ...argv], { cwd, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
  return { code, out, err };
};

function repo() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-bug-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  g('add', '.'); g('commit', '-q', '-m', 'init');
  const doc = (slug, name, text = `${name}\n`) => {
    fs.mkdirSync(path.join(d, 'docs', 'playbook', slug), { recursive: true });
    fs.writeFileSync(path.join(d, 'docs', 'playbook', slug, name), text);
  };
  const st = () => JSON.parse(fs.readFileSync(path.join(d, '.playbook', 'state.json'), 'utf8'));
  return { d, g, doc, st, done: () => fs.rmSync(d, { recursive: true, force: true }) };
}

const next = (d) => JSON.parse(run(d, 'next', '--json').out);

test('bug lane: risk propose --kind works before the bug gate and is fixed after it', () => {
  const r = repo();
  try {
    assert.strictEqual(run(r.d, 'init', 'b', '--title', 'B', '--bug').code, 0);
    const p = run(r.d, 'risk', 'propose', 'L1', '--kind', 'bugfix');
    assert.strictEqual(p.code, 0, p.err);
    assert.strictEqual(r.st().features.b.risk.kind, 'bugfix');
    r.doc('b', 'bug.md');
    run(r.d, 'request', 'bug');
    run(r.d, 'approve', 'bug');
    assert.match(run(r.d, 'risk', 'propose', '--kind', 'feature').err, /kind is fixed once the bug gate is approved/);
  } finally { r.done(); }
});

test('bug lane: only T0 may be a bootstrap task', () => {
  const tasksLib = require('../lib/tasks');
  const t = (id, kind) => ({ id, kind, tests: [], owns: ['src/x.js'], covers: [], depends_on: [], shared: [] });
  const errs = tasksLib.validate([t('T0', 'bootstrap'), t('T1', 'bootstrap')], [], { tdd: 'strict', lane: 'bug' }).map((e) => e.msg);
  assert.ok(errs.some((m) => /T1: only T0 may be a bootstrap task/.test(m)), errs.join('\n'));
  assert.ok(errs.some((m) => /task T1 must name its test file/.test(m)), 'a non-T0 bootstrap task still needs its tests');
  assert.ok(!errs.some((m) => /T0: only T0|task T0 must name its test/.test(m)), errs.join('\n'));
  assert.ok(!tasksLib.validate([t('T0', 'bootstrap'), t('T1', 'bootstrap')], [], {}).some((e) => /only T0/.test(e.msg)), 'other lanes are unchanged');
});

test('bug lane: gates run bug, tasks, review, release; bug.md is the first document', () => {
  const r = repo();
  try {
    assert.strictEqual(run(r.d, 'init', 'b', '--title', 'B', '--bug').code, 0);
    const f = r.st().features.b;
    assert.strictEqual(f.lane, 'bug');
    assert.deepStrictEqual(Object.keys(f.gates), ['bug', 'tasks', 'review', 'release']);
    assert.deepStrictEqual(next(r.d), { feature: 'b', stage: 'plan', gate: 'bug', action: 'write-bug', doc: 'docs/playbook/b/bug.md' });
    for (const g of ['intent', 'spec', 'plan']) assert.match(run(r.d, 'request', g).err, new RegExp(`has no ${g} gate`));
    r.doc('b', 'tasks.md');
    assert.match(run(r.d, 'request', 'tasks').err, /gate bug must be approved first/);
    r.doc('b', 'bug.md');
    assert.strictEqual(run(r.d, 'request', 'bug').code, 0);
    assert.strictEqual(run(r.d, 'approve', 'bug').code, 0);
    assert.strictEqual(next(r.d).action, 'split-tasks');
    assert.match(run(r.d, 'status').out, /lane: bug\n {2}bug {5}approved\n {2}tasks/);
    // Reopening bug makes the later gates stale, in the lane's order.
    assert.strictEqual(run(r.d, 'request', 'tasks').code, 0);
    assert.strictEqual(run(r.d, 'reopen', 'bug').code, 0);
    assert.strictEqual(r.st().features.b.gates.tasks.status, 'stale');
    // The ledger replays the lane's gates and records the lane.
    const fs2 = r.st().features.b;
    assert.deepStrictEqual(evidence.verify(r.d, 'b', fs2), []);
    assert.strictEqual(evidence.read(r.d, 'b')[0].lane, 'bug');
    // feature new --bug works the same way.
    assert.strictEqual(run(r.d, 'feature', 'new', 'c', '--title', 'C', '--bug').code, 0);
    assert.strictEqual(next(r.d).action, 'write-bug');
  } finally { r.done(); }
});

test('the full lane is unchanged: six gates, no lane, no bug gate', () => {
  const r = repo();
  try {
    assert.strictEqual(run(r.d, 'init', 'f', '--title', 'F').code, 0);
    const f = r.st().features.f;
    assert.strictEqual(f.lane, undefined);
    assert.deepStrictEqual(Object.keys(f.gates), state.GATES);
    assert.deepStrictEqual(state.gatesOf(f), ['intent', 'spec', 'plan', 'tasks', 'review', 'release']);
    assert.strictEqual(next(r.d).action, 'write-intent');
    r.doc('f', 'bug.md');
    assert.match(run(r.d, 'request', 'bug').err, /has no bug gate/);
    assert.doesNotMatch(run(r.d, 'status').out, /lane:/);
  } finally { r.done(); }
});

test('the policy may name the bug gate; unknown gates are still refused', () => {
  const p = policy.parse('- tier: L0\n  policy: [bug, tasks]\n- tier: L1\n  policy: [bug]\n');
  assert.strictEqual(policy.mayApprove(p, 'L0', 'bug').ok, true);
  assert.strictEqual(policy.mayApprove(p, 'L1', 'bug').ok, true);
  assert.strictEqual(policy.mayApprove(p, 'L2', 'bug').ok, false);
  assert.throws(() => policy.parse('- tier: L0\n  policy: [bugs]\n'), /unknown gate "bugs"/);
  assert.deepStrictEqual(verdict.NEEDED.bug, ['doc-reviewer'], 'a policy approves bug only on a clean doc review');
});

const TASKS = '# Tasks\n\n```yaml\n- id: T0\n  title: Boot\n  owns: []\n  proof: node -e "0"\n  kind: bootstrap\n'
  + '- id: T1\n  title: Fix\n  depends_on: [T0]\n  owns: [src/one.js, test/one.test.js]\n  tests: [test/one.test.js]\n  proof: node test/one.test.js\n```\n';
const TEST = "const assert = require('assert');\nlet m = null;\ntry { m = require('../src/one.js'); } catch { m = null; }\nassert.strictEqual(m && m.one(), 1, 'one.test.js: one() must return 1');\n";
const GREEN = 'module.exports = { one: () => 1 };\n';

function bugTask() {
  const r = repo();
  assert.strictEqual(run(r.d, 'init', 'b', '--title', 'B', '--bug').code, 0);
  assert.strictEqual(run(r.d, 'config', 'set', 'tdd', 'off').code, 0, 'the lane enforces red even with tdd off');
  r.doc('b', 'tasks.md', TASKS);
  assert.strictEqual(run(r.d, 'tasks', 'validate').code, 0);
  const wt = r.d + '-wt';
  r.g('worktree', 'add', '-q', '-b', 'playbook/b-t1', wt);
  assert.strictEqual(run(wt, 'task', 'start', 'T1').code, 0);
  const put = (p, text) => { fs.mkdirSync(path.dirname(path.join(wt, p)), { recursive: true }); fs.writeFileSync(path.join(wt, p), text); };
  const done = () => {
    try { r.g('worktree', 'remove', '--force', wt); } catch { /* ignore */ }
    r.done();
    fs.rmSync(wt, { recursive: true, force: true });
  };
  return { ...r, wt, put, done };
}

test('bug lane: tasks must name tests, every task is a bugfix, and green without red is refused', () => {
  const s = bugTask();
  try {
    const a = JSON.parse(fs.readFileSync(path.join(s.wt, '.playbook', 'active-task.json'), 'utf8'));
    assert.deepStrictEqual([a.kind, a.tdd], ['bugfix', 'strict']);
    s.put('test/one.test.js', TEST);
    s.put('src/one.js', GREEN);
    assert.strictEqual(run(s.wt, 'proof').code, 0);
    assert.match(run(s.d, 'task', 'check', 'T1').err, /no red run before the green one/);
    const d = run(s.d, 'task', 'set', 'T1', 'done');
    assert.strictEqual(d.code, 1);
    assert.match(d.err, /cannot be done in the bug lane: no red run/);
    assert.strictEqual(s.st().features.b.tasks.T1.status, 'in-progress');
    // The bootstrap task is not a bug fix.
    assert.strictEqual(run(s.d, 'task', 'set', 'T0', 'done').code, 0);
    // A task without tests is refused in this lane, whatever the tdd config.
    const add = run(s.d, 'task', 'add', 'X1', '--owns', 'src/x.js,test/x.test.js', '--proof', 'true', '--depends', 'T1');
    assert.match(add.err, /X1 must name its test file\(s\)/);
  } finally { s.done(); }
});

test('bug lane: red then green passes task check and done, and the ledger holds both', () => {
  const s = bugTask();
  try {
    s.put('test/one.test.js', TEST);
    const red = run(s.wt, 'proof', '--red');
    assert.strictEqual(red.code, 0, red.err);
    s.put('src/one.js', GREEN);
    assert.strictEqual(run(s.wt, 'proof').code, 0);
    assert.strictEqual(run(s.d, 'task', 'check', 'T1').code, 0);
    const d = run(s.d, 'task', 'set', 'T1', 'done');
    assert.strictEqual(d.code, 0, d.err);
    const proofs = evidence.read(s.d, 'b').filter((x) => x.type === 'proof');
    assert.deepStrictEqual(proofs.map((x) => [x.task, !!x.red, x.exit === 0]), [['T1', true, false], ['T1', false, true]]);
    assert.match(evidence.summary(s.d, 'b', s.st().features.b), /1 recorded red/);
  } finally { s.done(); }
});
